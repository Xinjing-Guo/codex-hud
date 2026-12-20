import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Events, Threads, tokens } from '../events.mjs';
import { Adapter, mapState, usageOf } from '../adapter.mjs';
import { configFor, keys, preset, presets, check } from '../settings.mjs';
import { fullLines, nativeLines, toTree, visibleWidth, stripAnsi } from '../render.mjs';
import { parseStatus } from '../vendor/src/git.ts';

const now = Date.UTC(2026, 11, 20, 6);
const dir = path.resolve(import.meta.dirname, '..');
function scratch(t) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-test-'));
  t.after(() => fs.rmSync(p, { recursive: true, force: true }));
  return p;
}
function send(log, type, payload = {}, dt = 0) {
  log.consume({
    type: 'event_msg',
    timestamp: new Date(now + dt).toISOString(),
    payload: { type, ...payload },
  });
}
const win = (n, m = 10080) => ({ window_minutes: m, used_percent: n, resets_at: now / 1000 + 7200 });
const limit = (w, b) => ({ limit_id: 'codex', primary_limit: w, secondary_limit: b });
const state = (pct = 42) => ({
  thread: {
    id: 'sample',
    model: { display_name: 'GPT-Test', reasoning_level: 'high' },
    usage: { context: { used_tokens: pct * 1000, context_window_size: 100000, used_percentage: pct } },
  },
  account: { rate_limits: [limit(win(4))] },
});
function frame(log = new Events(), s = state(), cfg = configFor(presets.full)) {
  return mapState(s, { log, meta: {}, children: [] }, cfg, now);
}
const flat = (lines) => lines.map(stripAnsi).join('\n');
const output = (ctx) => flat(fullLines(ctx, 120, now));

test('weekly-only, both slots, clamping, threshold colours, fractional and exhausted allowance', () => {
  for (const [used, shown, color] of [
    [0, '100%', 'blue'],
    [4, '96%', 'blue'],
    [75, '25%', 'magenta'],
    [90, '10%', 'red'],
    [99.8, '<1%', 'red'],
    [105, '0%', 'red'],
  ]) {
    const s = state();
    s.account.rate_limits = [limit(win(used))];
    const ctx = frame(new Events(), s);
    const lines = nativeLines(ctx, 110, now);
    assert.ok(flat(lines).includes('剩余 ' + shown), flat(lines));
    assert.ok(!flat(lines).includes('5h '));
    assert.ok(JSON.stringify(toTree(lines)).includes('"color":"' + color + '"'));
    if (used === 99.8) assert.match(flat(lines), /▏/);
    if (used > 100) assert.match(flat(lines), /已达上限/);
  }
  const x = usageOf([limit(win(21, 300), win(24))], now);
  assert.deepEqual([x.fiveHour, x.sevenDay], [21, 24]);
  assert.equal(usageOf([limit(win(15, 180))], now), null);
  assert.equal(usageOf([limit({ ...win(10), resets_at: now / 1000 - 1 })], now), null);
  assert.equal(usageOf([{ ...limit(win(80)), limit_id: 'other' }], now).sevenDay, null);
  assert.equal(usageOf([limit(win('bad'))], now), null);
});
test('context uses the active snapshot, does not invent data, supports all four modes', () => {
  const l = new Events();
  send(l, 'token_count', {
    info: {
      model_context_window: 100000,
      last_token_usage: { total_tokens: 85000, input_tokens: 82000, cached_input_tokens: 55000 },
    },
  });
  const ctx = frame(l, state(91));
  assert.match(output(ctx), /91% \(91k\/100k\).+缓存/);
  ctx.config.display.contextValue = 'remaining';
  assert.match(output(ctx), / 9% /);
  ctx.config.display.contextValue = 'tokens';
  assert.match(output(ctx), /91k\/100k/);
  ctx.config.display.contextValue = 'percent';
  assert.doesNotMatch(output(ctx), /91k\/100k/);
  assert.match(output(frame(new Events(), {})), /--/);
  assert.match(output(frame(l, {})), /85%/);
  assert.match(output(frame(new Events(), state(0))), /0%/);
});
test('never count cache reads as uploaded tokens or duplicate cumulative samples', () => {
  const l = new Events(),
    u = { input_tokens: 1000, cached_input_tokens: 900, cache_write_input_tokens: 10, output_tokens: 200 };
  assert.deepEqual(tokens(u), {
    inputTokens: 90,
    cacheReadTokens: 900,
    cacheCreationTokens: 10,
    outputTokens: 200,
  });
  send(l, 'task_started', {}, -10000);
  send(l, 'token_usage_record', { thread_token_usage: u, turn_token_usage: u, usage: u });
  send(l, 'token_count', { info: { total_token_usage: u, last_token_usage: u } }, 1000);
  assert.equal(l.rate, 40);
  assert.equal(l.speed, 20);
  assert.equal(l.samples.length, 1);
  assert.match(output(frame(l)), /↑100 ↓200 · 40\/min/);
});
test('running, typed execution and outer wrapper count once; unrelated concurrent result survives', () => {
  const l = new Events();
  send(l, 'custom_tool_call', { name: 'exec', input: 'tools.exec_command({cmd:"cat x"})', call_id: 'a' });
  send(l, 'function_call', { name: 'read_file', arguments: '{"path":"b.txt"}', call_id: 'b' });
  assert.match(output(frame(l)), /[◐◓◑◒] Read/);
  const item = {
    id: 'exec-1',
    type: 'CommandExecution',
    status: 'completed',
    command: ['/bin/bash', '-c', 'cat x'],
  };
  send(l, 'item_completed', { item });
  send(l, 'item_completed', { item });
  send(l, 'custom_tool_call_output', { call_id: 'a' });
  send(l, 'function_call_output', { call_id: 'b' });
  assert.equal(l.pending.size, 0);
  assert.equal(l.completed.get('completed:Read').count, 2);
  assert.match(output(frame(l)), /Read ×2/);
});
test('exec, patch, MCP lifecycle and aborted turns', () => {
  const l = new Events();
  send(l, 'exec_command_begin', { call_id: 's', command: ['bash', '-c', 'rg string'] });
  send(l, 'exec_command_end', { call_id: 's', exit_code: 1 });
  send(l, 'patch_apply_begin', { call_id: 'p', changes: { 'file.ts': {} } });
  assert.match(output(frame(l)), /Edit: file.ts/);
  send(l, 'patch_apply_end', { call_id: 'p', success: true });
  send(l, 'item_completed', {
    item: { id: 'm', type: 'McpToolCall', server: 'db', tool: 'status', status: 'failed' },
  });
  assert.match(output(frame(l)), /✗ Grep/);
  assert.equal(l.mcp.get('db'), true);
  send(l, 'item_completed', {
    item: { id: 'n', type: 'McpToolCall', server: 'db', tool: 'status', status: 'completed' },
  });
  assert.equal(l.mcp.get('db'), false);
  send(l, 'function_call', { name: 'exec_command', arguments: '{"cmd":"echo private-data"}', call_id: 'x' });
  assert.doesNotMatch(output(frame(l)), /private-data/);
  send(l, 'turn_aborted');
  assert.equal(l.pending.size, 0);
});
test('plans, Markdown checklists, completion, subagent model, effort and elapsed time', () => {
  const l = new Events();
  send(l, 'function_call', {
    name: 'update_plan',
    call_id: 'plan',
    arguments: JSON.stringify({
      plan: [
        { step: 'A', status: 'completed' },
        { step: 'B', status: 'in_progress' },
      ],
    }),
  });
  send(
    l,
    'item_completed',
    {
      item: {
        type: 'SubAgentActivity',
        agent_thread_id: 'child',
        agent_path: '/root/review',
        model: 'gpt-test',
        reasoning_effort: 'high',
        kind: 'started',
      },
    },
    -64000
  );
  assert.match(output(frame(l)), /▸ B \(1\/2\)/);
  assert.match(output(frame(l)), /◐ review \[gpt-test high\] \(1m 4s\)/);
  send(l, 'item_completed', { item: { type: 'Plan', text: '- [x] A\n- [x] B' } });
  send(l, 'item_completed', {
    item: { type: 'SubAgentActivity', agent_thread_id: 'child', kind: 'completed' },
  });
  assert.match(output(frame(l)), /全部完成 \(2\/2\)/);
  assert.match(output(frame(l)), /✓ review/);
  assert.equal(frame(l).transcript.openTasks.length, 0);
});
test('no activity leaks between threads; SQLite and JSONL are opened by exact thread id', (t) => {
  const home = scratch(t),
    sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec(
    'CREATE TABLE threads (id,rollout_path,created_at,model,model_provider,reasoning_effort,name,cwd,cli_version)'
  );
  for (const id of ['one', 'two']) {
    const f = path.join(sessions, 'rollout-' + id + '.jsonl');
    fs.writeFileSync(
      f,
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        payload: {
          type: 'function_call',
          name: 'read_file',
          arguments: JSON.stringify({ path: id + '.md' }),
          call_id: id,
        },
      }) + '\n'
    );
    db.prepare('INSERT INTO threads(id,rollout_path,name) VALUES (?,?,?)').run(id, f, id);
  }
  db.close();
  const threads = new Threads(home);
  for (const id of ['one', 'two', 'one']) {
    const { log } = threads.load(id);
    assert.deepEqual([...log.pending.keys()], [id]);
  }
  assert.equal(threads.load('../one').log.pending.size, 0);
  assert.equal(threads.load('unknown').log.pending.size, 0);
  threads.connection.close();
});
test('partial UTF-8 lines, malformed records, truncation, compaction and append only', (t) => {
  const file = path.join(scratch(t), 'x'),
    l = new Events();
  const b = Buffer.from(
    JSON.stringify({
      timestamp: new Date(now).toISOString(),
      payload: { type: 'plan_update', plan: [{ step: '测试', status: 'pending' }] },
    }) + '\n'
  );
  const split = b.indexOf('测') + 1;
  fs.writeFileSync(file, b.subarray(0, split));
  l.read(file);
  assert.equal(l.todos.length, 0);
  fs.appendFileSync(file, b.subarray(split));
  l.read(file);
  l.read(file);
  assert.equal(l.todos[0].content, '测试');
  fs.writeFileSync(file, 'bad\n');
  l.read(file);
  assert.equal(l.todos.length, 0);
  send(l, 'compacted');
  send(l, 'context_compacted', {}, 2);
  assert.equal(l.compactions, 1);
});
test('compact, narrow and wide native views keep context, quota, and tool counts pinned', () => {
  const l = new Events();
  l.record('Read', '', 'completed', new Date(now), 7);
  l.record('Grep', '', 'completed', new Date(now), 4);
  l.plan([{ step: '正在验证中文和 emoji 🧪', status: 'inProgress' }]);
  const ctx = frame(l);
  ctx.stdin.session_name = '中文项目 '.repeat(20);
  ctx.config.display.rowGap = 1;
  for (const w of [38, 48, 60, 78, 90, 110, 160])
    for (let i = 0; i < 12; i++) {
      const lines = nativeLines(ctx, w, now + i * 5000);
      assert.equal(lines.length, 3);
      assert.ok(
        lines.every((s) => visibleWidth(s) <= w),
        flat(lines)
      );
      assert.match(stripAnsi(lines[0]), /42%.*42k\/100k.*96%/);
      assert.equal(lines[1], '');
      assert.equal(toTree(lines).props.gap, 1);
      assert.match(stripAnsi(lines[2]), /工具 .*Read ×7/);
      assert.ok(Buffer.byteLength(JSON.stringify(toTree(lines))) < 65536);
    }
  const inline = flat(nativeLines(ctx, 90, now, 1));
  assert.match(inline, /42k\/100k.*96%.*工具/);
  ctx.config.lineLayout = 'compact';
  assert.ok(nativeLines(ctx, 80, now).length <= 3);
});
test('colours, names, UTF-8 and terminal control stripping', () => {
  const s = state();
  s.thread.name = '测试\x1b[31mx\x1b[0m\u202e';
  s.thread.model.display_name = 'A\x1b]52;;unsafe\x07B';
  const ctx = frame(new Events(), s);
  ctx.config.colors.context = '#123456';
  const t = JSON.stringify(toTree(nativeLines(ctx, 100, now)));
  assert.ok(t.includes('#123456'));
  assert.ok(!t.includes('unsafe'));
  assert.ok(!t.includes('\u202e'));
  assert.ok(!t.includes('\\u001b'));
});
test('preset coverage, schema, git branch and file counts', () => {
  assert.ok(keys().length >= 120);
  assert.ok(check('display.contextValue', 'bogus'));
  assert.ok(check('__proto__.x', 5));
  const min = configFor(preset('minimal'));
  assert.ok(!min.display.showTools && !min.display.showUsage);
  assert.match(output(frame(new Events(), state(), min)), /42%/);
  const parsed = parseStatus('# branch.head main\0# branch.ab +2 -1\0? new.txt\0');
  assert.equal(parsed.ahead, 2);
  assert.equal(parsed.behind, 1);
  assert.equal(parsed.fileStats.untracked, 1);
  const ctx = frame();
  ctx.gitStatus = { branch: 'main', isDirty: true, ...parsed };
  assert.match(output(ctx), /git:\(main\* ↑2 ↓1 \?1\)/);
});
test('real Git repository, AGENTS, deduplicated hooks, hidden disabled MCP', async (t) => {
  const tmp = scratch(t),
    home = path.join(tmp, '.codex');
  fs.mkdirSync(path.join(home, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(home, 'rules', 'a.rules'), '');
  fs.writeFileSync(path.join(home, 'AGENTS.md'), '');
  fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '');
  fs.writeFileSync(
    path.join(home, 'config.toml'),
    '[mcp_servers.a]\nenabled=true\n[mcp_servers.b]\nenabled=false'
  );
  fs.writeFileSync(path.join(home, 'hooks.json'), '{"hooks":{"Stop":[{"hooks":[{},{}]}]}}');
  execFileSync('git', ['init', '-q'], { cwd: tmp });
  const s = state();
  s.thread.workspace = { cwd: tmp };
  const x = await new Adapter(home).context(s, configFor(presets.full), { now });
  assert.equal(x.gitStatus?.isDirty, true);
  assert.deepEqual([x.claudeMdCount, x.rulesCount, x.hooksCount, x.mcpCount], [2, 1, 2, 1]);
});
test('actual stdio MCP protocol: bad JSON, notification, discovery, two snapshots, unknown URI', (t) => {
  const tmp = scratch(t);
  const rpc = (method, id, params = {}) => JSON.stringify({ jsonrpc: '2.0', method, id, params });
  const read = (id, state) =>
    rpc('resources/read', id, {
      uri: 'ui://weekly-hud/footer',
      _meta: { 'com.openai/codex-statusline-state': state },
    });
  const input =
    [
      '{',
      rpc('initialize', 1),
      rpc('notifications/initialized'),
      rpc('tools/list', 2),
      rpc('resources/list', 3),
      read(4, state()),
      read(5, state(89)),
      rpc('resources/read', 6, { uri: 'bad' }),
    ].join('\n') + '\n';
  const r = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(dir, 'provider.mjs')],
    {
      input,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, CODEX_HOME: tmp, CODEX_HUD_DISABLE: '0' },
    }
  );
  assert.equal(r.status, 0, r.stderr);
  const replies = r.stdout
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
  assert.equal(replies.length, 7);
  assert.equal(replies[0].error.code, -32700);
  const tool = replies[2].result.tools[0];
  assert.equal(tool._meta['openai/ui'].entrypoints[0].resourceUri, replies[3].result.resources[0].uri);
  for (const [i, n] of [
    [4, 42],
    [5, 89],
  ]) {
    const tree = JSON.parse(replies[i].result.contents[0].text);
    assert.equal(tree.type, 'col');
    assert.ok(JSON.stringify(tree).includes(n + '%'));
  }
  assert.equal(replies[6].error.code, -32602);
});
test('preview and failed edits are read-only; save and undo preserve settings', (t) => {
  const home = scratch(t),
    file = path.join(home, 'hud/config.json');
  const cmd = (...args) =>
    spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', path.join(dir, 'cli.mjs'), ...args],
      { encoding: 'utf8', env: { ...process.env, CODEX_HOME: home } }
    );
  assert.equal(cmd('preview', '--native').status, 0);
  assert.ok(!fs.existsSync(file));
  assert.equal(cmd('set', 'display.showTools=xx').status, 1);
  assert.ok(!fs.existsSync(file));
  assert.equal(cmd('set', 'display.showTools=false').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file)).display.showTools, false);
  assert.equal(cmd('undo').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file)).display.showTools, true);
});

test('spaced and tight native footers animate agents and keep tools and elapsed time', () => {
  const l = new Events();
  send(l, 'task_started', {}, -12000);
  send(
    l,
    'item_completed',
    {
      item: {
        type: 'SubAgentActivity',
        agent_thread_id: 'reviewer',
        agent_path: '/root/check',
        model: 'gpt-test',
        kind: 'started',
      },
    },
    -9000
  );
  l.record('Read', '', 'completed', new Date(now), 3);
  const ctx = frame(l);
  assert.equal(ctx.config.display.rowGap, 0);
  assert.ok(fullLines(ctx, 100, now).every(Boolean));
  assert.match(flat(nativeLines(ctx, 100, now)), /Read ×3.*◐ check.*9s/);
  ctx.config.display.rowGap = 1;
  const a = nativeLines(ctx, 100, now),
    b = nativeLines(ctx, 100, now + 1000);
  assert.equal(a[1], '');
  assert.equal(toTree(a).props.gap, 1);
  assert.equal(toTree(a).children.length, 2);
  assert.match(flat(a), /Read ×3.*◐ check.*9s/);
  assert.match(flat(b), /Read ×3.*◓ check.*10s/);
  send(
    l,
    'item_completed',
    { item: { type: 'SubAgentActivity', agent_thread_id: 'reviewer', kind: 'completed' } },
    2000
  );
  const ended = frame(l);
  assert.match(flat(nativeLines(ended, 100, now + 64000)), /主代理 执行中 1m 16s/);
  ended.config.display.rowGap = 1;
  assert.match(flat(nativeLines(ended, 100, now + 3000)), /✓ check.*11s/);
  assert.doesNotMatch(flat(nativeLines(ended, 100, now + 64000)), /✓ check/);
  assert.match(flat(nativeLines(ended, 100, now + 64000)), /主代理 执行中 1m 16s/);
  ctx.config.display.rowGap = 0;
  const tight = nativeLines(ctx, 90, now);
  assert.equal(toTree(tight).props.gap, 0);
  assert.equal(tight.filter(Boolean).length, 3);
  assert.match(stripAnsi(tight[1]), /42k\/100k/);
});

test('the full panel sacrifices empty lines before hiding content', async () => {
  const { fitPanel } = await import('../panel.mjs');
  const lines = ['model', '', 'context', '', 'tools', '', 'agent', '', 'task'];
  assert.deepEqual(fitPanel(lines, 9), lines);
  assert.deepEqual(fitPanel(lines, 5), lines.filter(Boolean));
  assert.deepEqual(fitPanel(lines, 6), ['model', '', 'context', 'tools', 'agent', 'task']);
  assert.deepEqual(fitPanel(lines, 3, 0), ['model', 'context', 'tools']);
  assert.deepEqual(fitPanel(lines, 3, 5000), ['model', 'context', 'agent']);
});
