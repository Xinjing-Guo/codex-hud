import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { displayLabel } from './vendor/src/utils/sanitize.ts';

export const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(id);
const safe = (s, n = 64) => displayLabel(s, n, '…');
const finite = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
const obj = (x) => {
  try {
    return (typeof x === 'string' ? JSON.parse(x) : x) || {};
  } catch {
    return {};
  }
};
export function tokens(u) {
  if (!u || typeof u !== 'object') return;
  const cacheReadTokens = finite(u.cached_input_tokens ?? u.cache_read_input_tokens);
  const cacheCreationTokens = finite(u.cache_write_input_tokens);
  return {
    inputTokens: Math.max(
      0,
      finite(u.input_tokens ?? u.total_input_tokens) - cacheReadTokens - cacheCreationTokens
    ),
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens: finite(u.output_tokens),
  };
}

function unique(arr, value) {
  if (value && !arr.includes(value) && arr.length < 100) arr.push(value);
}
function command(cmd, parsed) {
  if (Array.isArray(cmd)) cmd = cmd.at(-1);
  if (typeof cmd !== 'string') cmd = '';
  const kind = parsed?.[0]?.type;
  const program = cmd?.trim().match(/^(?:[\w./-]+\/)?([\w.-]+)/)?.[1] ?? '';
  const file =
    parsed?.[0]?.path ??
    parsed?.[0]?.name ??
    cmd?.match(/^(?:cat|head|tail|less|sed|wc)\s+(?:-[^ ]+\s+)*([^ |;\n]+)/)?.[1];
  if (kind === 'read' || /^(cat|head|tail|less|sed|wc)$/.test(program)) return ['Read', file];
  if (kind === 'search' || /^(rg|grep|ag|find|fd)$/.test(program)) return ['Grep', parsed?.[0]?.path];
  if (kind === 'list_files' || /^(ls|tree)$/.test(program)) return ['List', parsed?.[0]?.path];
  if (program === 'git') return ['Git', cmd.match(/git\s+([a-z-]+)/)?.[1]];
  return ['Bash', program]; // Never place an arbitrary command or its arguments in the footer.
}
function describe(name, arg, src) {
  if (name === 'exec') {
    if (/tools\.apply_patch\(/.test(src)) name = 'apply_patch';
    else if (/tools\.web__run\(/.test(src)) name = 'Web';
    else if (/tools\.view_image\(/.test(src)) name = 'Image';
    else if (/tools\.exec_command\(/.test(src)) name = 'exec_command';
    else name = src.match(/tools\.(mcp__\w+)/)?.[1] ?? 'Exec';
  }
  if (/^(exec_command|shell|shell_command|local_shell)$/.test(name))
    return command(
      arg.cmd ??
        (Array.isArray(arg.command) ? arg.command.at(-1) : arg.command) ??
        src.match(/cmd\s*:\s*["'\x60]([^"'\x60]*)/)?.[1] ??
        ''
    );
  if (name === 'apply_patch') return ['Edit', src.match(/\*\*\* (?:Update|Add|Delete) File: ([^\n]+)/)?.[1]];
  const alias = {
    list_dir: 'List',
    read_file: 'Read',
    grep_files: 'Grep',
    write_stdin: 'Terminal',
    view_image: 'Image',
    update_plan: 'Plan',
    spawn_agent: 'Agent',
    wait_agent: 'Wait',
    web_search: 'Web',
    web__run: 'Web',
  };
  return [alias[name] ?? name, arg.file_path ?? arg.path ?? arg.task_name];
}
const failed = (s) => /error|fail|abort|interrupt|cancel|declin|timeout/i.test(s ?? '');
const running = (s) => /running|in[_-]?progress|pending|started|working|active/i.test(s ?? '');

export class Events {
  constructor() {
    this.pending = new Map();
    this.completed = new Map();
    this.agents = new Map();
    this.mcp = new Map();
    this.skills = [];
    this.todos = [];
    this.samples = [];
    this.compactions = 0;
    this.offset = 0;
    this.ids = new Set();
  }
  record(name, target, status, time, count = 1) {
    name = safe(name) || 'Tool';
    const server = name.match(/^mcp__(.+)__[^_].*$/)?.[1];
    if (server && this.mcp.size < 128) this.mcp.set(server, status === 'error');
    if (this.completed.size > 192) name = 'Other';
    const key = status + ':' + name;
    this.completed.set(key, {
      name,
      target: safe(target),
      status,
      startTime: time,
      endTime: time,
      count: (this.completed.get(key)?.count ?? 0) + count,
    });
  }
  checklist(text) {
    const steps = Array.from(text.matchAll(/^\s*[-*]\s+\[([ xX>~])\]\s+(.+)$/gm), (m) => ({
      step: m[2],
      status: /x/i.test(m[1]) ? 'completed' : m[1] === ' ' ? 'pending' : 'in_progress',
    }));
    if (steps.length) this.plan(steps);
  }
  plan(list) {
    if (Array.isArray(list))
      this.todos = list
        .filter(Boolean)
        .slice(0, 512)
        .map((x) => ({
          content: safe(x.step ?? x.content ?? x.text ?? x.title, 120),
          status: /complete|done/i.test(x.status)
            ? 'completed'
            : running(x.status)
              ? 'in_progress'
              : 'pending',
        }))
        .filter((x) => x.content);
  }
  agent(id, info, time) {
    if (!validId(id)) return;
    const prev = this.agents.get(id);
    const state = typeof info.status === 'object' ? Object.keys(info.status ?? {})[0] : info.status;
    const status = running(state) || !state ? 'running' : 'completed';
    const type = safe(
      info.agent_type ||
        info.agent_role ||
        info.task_name ||
        info.nickname ||
        info.name ||
        prev?.type ||
        'agent',
      32
    );
    this.agents.set(id, {
      id,
      type: failed(state) ? '✗ ' + type : type,
      model: safe(info.model ?? prev?.model),
      effort: safe(info.effort ?? prev?.effort),
      description: safe(info.description || info.message || prev?.description, 64),
      status,
      startTime: prev?.startTime ?? time,
      endTime: status === 'completed' ? (prev?.endTime ?? time) : undefined,
    });
    if (this.agents.size > 128) this.agents.delete(this.agents.keys().next().value);
  }
  finish(id, p, time) {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (id) this.ids.add(id);
    this.pending.delete(id);
    const out = Array.isArray(p.output) ? p.output[0]?.text : p.output;
    const result = typeof out === 'string' && out.length > 16000 ? {} : obj(out);
    const error =
      failed(p.status) ||
      p.is_error ||
      result.isError ||
      result.error ||
      (typeof out === 'string' &&
        /^(?:Process exited with code [1-9]|Script failed|Error:|Exit code: [1-9])/m.test(out.slice(0, 350)));
    if (pending.name === 'Agent' && !error)
      this.agent(
        result.agent_id ?? result.id ?? result.nickname,
        { ...pending.agent, nickname: result.nickname },
        pending.startTime
      );
    if (result.status && typeof result.status === 'object') {
      for (const [key, status] of Object.entries(result.status))
        if (this.agents.has(key)) this.agent(key, { status }, time);
    }
    if (!pending.handled) this.record(pending.name, pending.target, error ? 'error' : 'completed', time);
  }
  item(item, time, started) {
    const id = item.id;
    if (typeof item.type === 'string' && /^[a-z]/.test(item.type))
      item = { ...item, type: item.type[0].toUpperCase() + item.type.slice(1) };
    if (/^(SubAgentActivity|subAgentActivity|sub_agent_activity)$/.test(item.type)) {
      const key = item.agent_thread_id ?? item.agentThreadId;
      const role = (item.agent_path ?? item.agentPath)?.split('/').at(-1);
      this.agent(
        key,
        {
          task_name: role,
          model: item.model,
          effort: item.reasoning_effort ?? item.reasoningEffort,
          status: /completed|interrupted/i.test(item.kind) ? item.kind : 'running',
        },
        time
      );
      return;
    }
    if (item.type === 'AgentMessage') this.lastAssistantResponseAt = time;
    if (item.type === 'Plan' || item.type === 'PlanUpdate') {
      if (typeof item.text === 'string') this.checklist(item.text);
      else this.plan(item.plan ?? item.steps);
    }
    let pair;
    switch (item.type) {
      case 'CommandExecution':
        pair = command(item.command, item.parsed_cmd);
        break;
      case 'FileChange':
        pair = ['Edit', item.changes?.[0]?.path ?? Object.keys(item.changes ?? {})[0]];
        break;
      case 'McpToolCall':
        pair = ['mcp__' + item.server + '__' + item.tool];
        break;
      case 'WebSearch':
        pair = ['Web'];
        break;
      case 'Extension':
        if (/search|web/i.test(item.kind)) pair = ['Web'];
        break;
      case 'DynamicToolCall':
        pair = [item.tool];
        break;
      case 'CollabAgentToolCall':
        for (const key of item.receiver_thread_ids ?? item.receiverThreadIds ?? [])
          this.agent(
            key,
            {
              message: item.prompt,
              model: item.model,
              effort: item.reasoning_effort ?? item.reasoningEffort,
              status: item.agents_states?.[key]?.status ?? item.agentsStates?.[key]?.status ?? 'running',
            },
            time
          );
        pair = ['Agent'];
        break;
    }
    if (!pair || !pair[0]) return;
    if (started || running(item.status)) {
      if (this.pending.size >= 128) this.pending.delete(this.pending.keys().next().value);
      this.pending.set(id, { name: pair[0], target: safe(pair[1]), status: 'running', startTime: time });
      return;
    }
    this.pending.delete(id);
    if (id && this.ids.has(id)) return;
    if (id) this.ids.add(id);
    // Code-mode wraps one or more typed executions in one outer exec call.
    // A parallel function with its own ID must still count when its result arrives.
    const wrapper =
      [...this.pending.values()].find((x) => x.wrapper && x.name === pair[0]) ??
      [...this.pending.values()].find((x) => x.wrapper && x.name === 'Exec');
    if (wrapper) wrapper.handled = true;
    if (item.type === 'McpToolCall')
      this.mcp.set(safe(item.server), failed(item.status) || !!item.result?.isError);
    this.record(
      pair[0],
      pair[1],
      failed(item.status) || item.exit_code > 0 || item.result?.isError ? 'error' : 'completed',
      time
    );
    if (item.command)
      this.readSkills(Array.isArray(item.command) ? item.command.join(' ') : String(item.command));
  }
  readSkills(src) {
    for (const m of src.matchAll(/\/skills\/([\w.-]+)\/SKILL\.md\b/g)) unique(this.skills, m[1]);
  }
  consume(e) {
    const p = e?.payload ?? {};
    const ms = Date.parse(e.timestamp);
    if (!Number.isFinite(ms)) return;
    const time = new Date(ms),
      type = p.type ?? e.type;
    if (!this.start) this.start = time;
    if (this.ids.size > 512) this.ids.delete(this.ids.values().next().value);
    switch (type) {
      case 'session_meta':
        this.start = time;
        this.cwd = p.cwd;
        this.roots = p.runtime_workspace_roots;
        this.provider = p.model_provider;
        this.version = p.cli_version;
        break;
      case 'turn_context':
        this.model = p.model;
        this.effort = p.effort;
        this.cwd = p.cwd ?? this.cwd;
        break;
      case 'task_started':
        this.pending.clear();
        this.turn = undefined;
        this.taskStart = ms;
        this.current = true;
        this.size = p.model_context_window ?? this.size;
        this.base = this.total;
        break;
      case 'task_complete':
      case 'turn_aborted':
      case 'turn_failed':
        this.pending.clear();
        this.current = false;
        break;
      case 'compacted':
      case 'context_compacted':
        if (!this.lastCompact || ms - this.lastCompact > 1000) this.compactions++;
        this.lastCompact = ms;
        this.last = undefined;
        break;
      case 'token_usage_record':
        this.turn = tokens(p.turn_token_usage);
        this.total = tokens(p.thread_token_usage) ?? this.total;
        this.last = p.usage ?? this.last;
        this.sample(ms);
        break;
      case 'token_count': {
        if (p.rate_limits?.limit_id === 'codex') {
          this.limits = p.rate_limits;
          this.limitTime = ms;
        }
        const info = p.info;
        if (!info) break;
        this.size = info.model_context_window ?? this.size;
        this.last = info.last_token_usage ?? this.last;
        this.total = tokens(info.total_token_usage) ?? this.total;
        if (this.total && this.base)
          this.turn = Object.fromEntries(
            Object.entries(this.total).map(([k, v]) => [k, Math.max(0, v - this.base[k])])
          );
        this.sample(ms);
        break;
      }
      case 'message':
        if (p.role === 'assistant') this.lastAssistantResponseAt = time;
        break;
      case 'exec_command_begin':
      case 'exec_command_end':
      case 'mcp_tool_call_begin':
      case 'mcp_tool_call_end':
      case 'patch_apply_begin':
      case 'patch_apply_end':
      case 'web_search_begin':
      case 'web_search_end': {
        const kind = type.startsWith('exec')
          ? 'CommandExecution'
          : type.startsWith('mcp')
            ? 'McpToolCall'
            : type.startsWith('patch')
              ? 'FileChange'
              : 'WebSearch';
        const id = p.call_id ?? p.id;
        const item = {
          ...p,
          ...p.invocation,
          id,
          type: kind,
          status: p.success === false || p.result?.Err ? 'failed' : p.status,
        };
        if (this.pending.has(id) && !type.endsWith('begin') && !p.command && !p.invocation && !p.changes) {
          this.finish(id, { status: p.exit_code > 0 ? 'failed' : item.status }, time);
          this.ids.add(id);
        } else this.item(item, time, type.endsWith('begin'));
        break;
      }
      case 'turn_plan_updated':
      case 'plan_update':
      case 'plan_updated':
      case 'update_plan':
        this.plan(p.plan ?? p.steps);
        break;
      case 'item_started':
      case 'item_completed':
        this.item(p.item ?? {}, time, type === 'item_started');
        break;
      case 'collab_agent_spawn_end':
        this.agent(
          p.new_thread_id ?? p.agent_id,
          { ...p, message: p.prompt, nickname: p.new_agent_nickname },
          time
        );
        break;
      case 'collab_waiting_end':
        for (const [id, status] of Object.entries(p.statuses ?? {})) this.agent(id, { status }, time);
        break;
      case 'collab_close_end':
        this.agent(p.receiver_thread_id, { status: 'closed' }, time);
        break;
      case 'function_call':
      case 'custom_tool_call': {
        const src = String(p.arguments ?? p.input ?? ''),
          arg = obj(p.arguments);
        if (p.name === 'update_plan' || p.name === 'TodoWrite') this.plan(arg.plan ?? arg.todos);
        const [name, target] = describe(p.name, arg, src);
        if (name === 'Skill') unique(this.skills, safe(arg.skill));
        if (name === 'Read') this.readSkills(src);
        if (this.pending.size >= 128) this.pending.delete(this.pending.keys().next().value);
        this.pending.set(p.call_id, {
          name,
          target: safe(target),
          status: 'running',
          startTime: time,
          wrapper: p.name === 'exec',
          agent:
            name === 'Agent'
              ? {
                  task_name: arg.task_name,
                  agent_type: arg.agent_type,
                  model: arg.model,
                  message: safe(arg.message, 64),
                }
              : undefined,
        });
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
        this.finish(p.call_id, p, time);
        break;
    }
  }
  sample(ms) {
    const out = this.total?.outputTokens;
    if (out == null || this.previous === out) return;
    const prev = this.previous ?? 0;
    const duration = ms - Math.max(this.lastTime ?? 0, this.taskStart ?? ms);
    this.previous = out;
    this.lastTime = ms;
    if (out <= prev) return;
    this.samples.push({ ms, n: out - prev, duration });
    this.samples = this.samples.filter((x) => x.ms > ms - 300000).slice(-1024);
  }
  get rate() {
    return this.samples.reduce((sum, x) => sum + x.n, 0) / 5;
  }
  get speed() {
    const recent = this.samples.filter((x) => x.duration > 0 && x.ms > this.lastTime - 60000);
    return recent.length
      ? (1000 * recent.reduce((sum, x) => sum + x.n, 0)) / recent.reduce((sum, x) => sum + x.duration, 0)
      : null;
  }
  read(file) {
    if (!file) return this;
    const stat = fs.statSync(file);
    if (!stat.isFile()) return this;
    if (stat.ino !== this.ino || stat.size < this.offset) {
      for (const key of Object.keys(this)) delete this[key];
      Object.assign(this, new Events());
      this.ino = stat.ino;
    }
    if (stat.size === this.offset) return this;
    const fd = fs.openSync(file, 'r');
    try {
      // Bound a refresh even on a huge rollout. Commit complete JSON lines only.
      const end = Math.min(stat.size, this.offset + 8 * 1024 * 1024);
      while (this.offset < end) {
        const buf = Buffer.allocUnsafe(Math.min(256 * 1024, end - this.offset));
        const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
        if (!n) break;
        this.offset += n;
        let start = 0;
        while (start < n) {
          const pos = buf.indexOf(10, start);
          const part = buf.subarray(start, pos < 0 || pos >= n ? n : pos);
          if (!this.skip)
            this.partial = this.partial?.length ? Buffer.concat([this.partial, part]) : Buffer.from(part);
          if ((this.partial?.length ?? 0) > 4 * 1024 * 1024) {
            this.skip = true;
            this.partial = undefined;
          }
          if (pos < 0 || pos >= n) break;
          if (!this.skip) {
            try {
              this.consume(JSON.parse(this.partial.toString()));
            } catch {
              /* ignore corrupt records */
            }
          }
          this.partial = undefined;
          this.skip = false;
          start = pos + 1;
        }
      }
      this.loading = this.offset < stat.size;
    } finally {
      fs.closeSync(fd);
    }
    return this;
  }
}

export class Threads {
  constructor(home) {
    this.home = home;
    this.logs = new Map();
  }
  db() {
    if (!this.connection) {
      const filename = path.join(this.home, 'state_5.sqlite');
      if (!fs.existsSync(filename)) return;
      this.connection = new DatabaseSync(filename, { readOnly: true, timeout: 60 });
    }
    return this.connection;
  }
  latest() {
    try {
      return this.db()
        ?.prepare(
          'SELECT id FROM threads WHERE archived=0 AND has_user_event=1 AND agent_path IS NULL ORDER BY updated_at DESC LIMIT 1'
        )
        .get()?.id;
    } catch {
      return;
    }
  }
  load(id) {
    const empty = { log: new Events(), meta: {}, children: [] };
    if (!validId(id)) return empty;
    let meta,
      children = [];
    try {
      const db = this.db();
      meta = db
        ?.prepare(
          'SELECT id, rollout_path, created_at, model, model_provider, reasoning_effort, name, cwd, cli_version FROM threads WHERE id=?'
        )
        .get(id);
      if (meta)
        children = db
          .prepare(
            'SELECT t.id,t.agent_role,t.agent_nickname,t.model,t.reasoning_effort,t.name,t.created_at,t.updated_at,e.status FROM thread_spawn_edges e JOIN threads t ON t.id=e.child_thread_id WHERE e.parent_thread_id=? ORDER BY t.created_at DESC LIMIT 32'
          )
          .all(id);
    } catch {
      /* A migrating or locked index must not take down the status line. */
    }
    const log = this.logs.get(id) ?? new Events();
    this.logs.delete(id);
    this.logs.set(id, log);
    if (this.logs.size > 6) this.logs.delete(this.logs.keys().next().value);
    try {
      let file = meta?.rollout_path ?? log.file;
      if (!file && /^[\da-f]{8}-[\da-f]{4}-7/i.test(id)) {
        const stamp = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
        for (const dt of [0, -86400000, 86400000]) {
          const date = new Date(stamp + dt).toISOString().slice(0, 10).replaceAll('-', '/');
          const dir = path.join(this.home, 'sessions', date);
          if (!fs.existsSync(dir)) continue;
          const name = fs.readdirSync(dir).find((n) => n.endsWith('-' + id + '.jsonl'));
          if (name) {
            file = path.join(dir, name);
            break;
          }
        }
      }
      if (file && file.endsWith('-' + id + '.jsonl')) {
        const real = fs.realpathSync(file);
        const relative = path.relative(fs.realpathSync(path.join(this.home, 'sessions')), real);
        if (!relative.startsWith('..') && !path.isAbsolute(relative) && real.endsWith('-' + id + '.jsonl')) {
          log.read(real);
          log.file = real;
        }
      }
    } catch {
      /* No rollout is normal for a new or remote thread. */
    }
    let goal;
    try {
      const file = path.join(this.home, 'goals_1.sqlite');
      if (!this.goals && fs.existsSync(file))
        this.goals = new DatabaseSync(file, { readOnly: true, timeout: 50 });
      goal = this.goals
        ?.prepare('SELECT status,substr(objective,1,100) AS objective FROM thread_goals WHERE thread_id=?')
        .get(id);
    } catch {
      /* Older versions have no goals table. */
    }
    return { log, meta: meta ?? {}, children, goal };
  }
}
