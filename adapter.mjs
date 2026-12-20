import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Threads, tokens, validId } from './events.mjs';
import { home, dir } from './settings.mjs';
import { createProbes, resolveUsagePaths, writeUsageSnapshot, runExtraCmd } from './vendor/collector.mjs';
import { getGitStatus } from './vendor/src/git.ts';
import { getJjStatus } from './vendor/src/jj.ts';
import { getMemoryUsage, readMemory } from './vendor/src/memory.ts';
import { getCostTotals } from './vendor/src/daily-cost.ts';
import { resolveUsage, externalUsageSnapshot } from './vendor/src/external-usage.ts';
import { displayLabel } from './vendor/src/utils/sanitize.ts';

const exec = promisify(execFile);
const clean = (s, n = 64) => displayLabel(s, n, '…');
const percent = (v) => (Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null);
const planLabel = (plan) =>
  ({
    prolite: 'Pro Lite',
    promax: 'Pro Max',
    pro: 'Pro',
    plus: 'Plus',
    free: 'Free',
    team: 'Team',
    enterprise: 'Enterprise',
    business: 'Business',
    edu: 'Edu',
    go: 'Go',
  })[plan] || clean(plan, 24);
const readableDate = (seconds) =>
  Number.isFinite(seconds) && seconds > 0 && seconds < 8640000000000 ? new Date(seconds * 1000) : null;
const noCounts = { claudeMdCount: 0, rulesCount: 0, mcpCount: 0, hooksCount: 0 };

export function usageOf(limits, now) {
  const out = {
    fiveHour: null,
    sevenDay: null,
    fiveHourResetAt: null,
    sevenDayResetAt: null,
    scopedWindows: [],
  };
  for (const snapshot of Array.isArray(limits) ? limits : []) {
    const main = snapshot?.limit_id?.toLowerCase() === 'codex';
    for (const win of [
      snapshot?.primary_limit ?? snapshot?.primary,
      snapshot?.secondary_limit ?? snapshot?.secondary,
    ]) {
      const used = percent(win?.used_percent);
      const reset = readableDate(win?.resets_at);
      if (used == null || (reset && reset.getTime() <= now)) continue;
      if (main && [300, 10080].includes(win.window_minutes)) {
        const name = win.window_minutes === 300 ? 'fiveHour' : 'sevenDay';
        out[name] = used;
        out[name + 'ResetAt'] = reset;
      } else if (!main && win.window_minutes === 10080 && snapshot.limit_id && out.scopedWindows.length < 4) {
        out.scopedWindows.push({
          label: clean(snapshot.limit_name || snapshot.limit_id, 22),
          percent: used,
          resetAt: reset,
        });
      }
    }
  }
  return out.fiveHour != null || out.sevenDay != null || out.scopedWindows.length ? out : null;
}

function worktree(cwd) {
  if (!cwd || !path.isAbsolute(cwd)) return;
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    const marker = path.join(folder, '.git');
    if (fs.existsSync(marker)) {
      if (
        fs.lstatSync(marker).isFile() &&
        fs.statSync(marker).size < 4096 &&
        /\/worktrees\//.test(fs.readFileSync(marker, 'utf8'))
      )
        return path.basename(folder);
      return;
    }
    if (path.dirname(folder) === folder) return;
  }
}

function agentList(log, children, now) {
  const agents = new Map(log.agents);
  for (const child of children) {
    const prior = agents.get(child.id);
    const active = /^(pending|active|running|open|in_progress|spawned)$/i.test(child.status);
    const finished = /^(completed|closed|error|failed|cancelled|aborted|shutdown)$/i.test(child.status);
    if (!active && !finished) continue;
    const start = readableDate(child.created_at) ?? prior?.startTime;
    if (!start) continue;
    agents.set(child.id, {
      id: child.id,
      type: clean(child.agent_nickname || child.agent_role || prior?.type || 'agent'),
      model: clean(child.model ?? prior?.model),
      effort: clean(child.reasoning_effort ?? prior?.effort),
      description: clean(child.name || prior?.description),
      startTime: start,
      status: finished ? 'completed' : 'running',
      endTime: finished ? (readableDate(child.updated_at) ?? start) : undefined,
    });
  }
  return [...agents.values()].filter((a) => a.status !== 'running' || now - a.startTime < 12 * 3600000);
}

export function mapState(state, data, config, now, { replay = false } = {}) {
  const { log, meta, children, goal } = data;
  const thread = state.thread ?? {},
    account = state.account ?? {},
    model = thread.model ?? {};
  const cwd = thread.workspace?.cwd ?? meta.cwd ?? log.cwd;
  const display = config.display,
    usage = thread.usage ?? {},
    ctx = usage.context ?? {};
  const total = tokens(usage.total) ?? log.total;
  const last = log.last;
  const size = ctx.context_window_size ?? log.size;
  const used = ctx.used_tokens ?? last?.total_tokens;
  const measured = used != null && size > 0 ? percent((used / size) * 100) : null;
  const pct =
    display.autocompactBuffer === 'disabled'
      ? (measured ?? percent(ctx.used_percentage))
      : (percent(ctx.used_percentage) ?? measured);
  const input = tokens(last);
  const cached = Math.min(input?.cacheReadTokens ?? 0, used ?? 0);
  const window = {
    context_window_size: size,
    used_percentage: pct,
    current_usage:
      used == null
        ? null
        : {
            input_tokens: Math.max(0, used - cached),
            cache_read_input_tokens: cached,
            output_tokens: input?.outputTokens,
          },
  };
  const agents = agentList(log, children, now);
  const sessionStart = log.start ?? readableDate(meta.created_at);
  const provider = clean(model.provider || meta.model_provider || log.provider);
  const otherProvider = provider && provider.toLowerCase() !== 'openai';
  const plan = otherProvider ? '' : planLabel(account.plan_type ?? log.limits?.plan_type);
  const limits = Array.isArray(account.rate_limits) ? account.rate_limits : [];
  // Use only this thread's snapshot. Never borrow a fallback from another conversation.
  const fresh = log.limitTime && (replay || now - log.limitTime <= config.usage.cacheTtlSeconds * 1000);
  const useLocal = !limits.length && fresh && log.limits && !otherProvider;
  const usageData = usageOf(useLocal ? [log.limits] : limits, now);
  const lastSeen = log.limits?.credits;
  const credits = usage.cost?.total_credits;
  const balance = lastSeen?.has_credits && fresh && !otherProvider ? Number(lastSeen.balance) : null;
  const name = clean(thread.name ?? meta.name, 52);
  const version = state.app?.cli_version ?? meta.cli_version ?? log.version;
  const inputTotal = total && total.inputTokens + total.cacheCreationTokens + total.cacheReadTokens;
  const roots = Array.isArray(log.roots) ? log.roots.filter((r) => typeof r === 'string' && r !== cwd) : [];
  const live = [...log.pending.values()].filter(
    (t) => now - t.startTime < 3600000 && (replay || thread.agent?.state !== 'ready')
  );
  const openTasks = agents
    .filter((a) => a.status === 'running')
    .map((a) => ({ kind: 'agent', startTime: a.startTime }));
  const run = thread.agent?.state ?? (log.current ? 'working' : 'ready');
  const actor = { state: run, startedAt: log.current ? log.taskStart : null };
  const stateNames = {
    working: '执行中',
    waiting: '等待中',
    thinking: '思考中',
    starting: '启动中',
    ready: '就绪',
  };
  const labels = [];
  if (display.showState && run !== 'ready')
    labels.push(config.language.startsWith('zh') ? (stateNames[run] ?? clean(run)) : clean(run));
  if (model.service_tier === 'fast' && display.showState) labels.push('Fast');
  if (display.showCredits && Number.isFinite(credits)) labels.push(credits + ' cr');
  if (display.showCredits && Number.isFinite(balance))
    labels.push((config.language.startsWith('zh') ? '余额 ' : 'Balance ') + balance + ' cr');
  if (log.loading) labels.push('…');
  const providerLabel = otherProvider
    ? provider
    : display.showPlan && plan
      ? plan
      : display.showProvider
        ? provider
        : '';
  const stdin = {
    session_id: thread.id,
    session_name: name,
    version,
    cwd,
    workspace: { current_dir: cwd, project_dir: log.cwd, added_dirs: roots },
    model: {
      id: model.id ?? meta.model ?? log.model,
      display_name: clean(model.display_name || model.id || meta.model || log.model || 'Codex'),
      providerLabel,
    },
    context_window: window,
    effort: { level: model.reasoning_level ?? meta.reasoning_effort ?? log.effort },
    cost: {
      total_cost_usd: usage.cost?.total_cost_usd,
      total_duration_ms: sessionStart ? Math.max(0, now - sessionStart) : undefined,
    },
    prompt_cache: {
      ...(usage.prompt_cache ?? {}),
      hit_ratio: inputTotal > 0 ? total.cacheReadTokens / inputTotal : usage.prompt_cache?.hit_ratio,
    },
    output_style: { name: state.app?.display_mode },
  };
  const todos =
    log.todos.length || !goal
      ? log.todos
      : [
          {
            content: clean(goal.objective, 90),
            status:
              goal.status === 'complete' ? 'completed' : goal.status === 'active' ? 'in_progress' : 'pending',
          },
        ];
  const transcript = {
    tools: [...log.completed.values(), ...live],
    agents,
    todos,
    skills: log.skills,
    mcpServers: [...log.mcp.keys()],
    mcpErrors: [...log.mcp].filter(([, err]) => err).map(([s]) => s),
    sessionStart,
    lastAssistantResponseAt: log.lastAssistantResponseAt,
    sessionTokens: total,
    lastTurnTokens: log.turn,
    contextTokens: used,
    compactionCount: log.compactions,
    lastAssistantModel: log.model,
    openTasks,
  };
  return {
    config,
    stdin,
    transcript,
    agent: actor,
    usageData,
    ...noCounts,
    outputSpeed: log.speed,
    trafficRate: log.rate,
    gitStatus: null,
    memoryUsage: null,
    costTotals: null,
    extraLabel: labels.join(' · '),
    authInfo: {
      method: plan || provider,
      user: clean(state.config?.profile ?? account.workspace?.headline),
      email: null,
    },
  };
}

export class Adapter {
  constructor(root = home) {
    this.threads = new Threads(root);
    this.root = root;
    this.cache = new Map();
  }
  async cached(key, ttl, fn, background = false) {
    const prev = this.cache.get(key);
    if (prev && prev.until > Date.now()) return prev.value;
    if (prev?.pending) return background ? prev.value : prev.pending;
    const entry = { value: prev?.value, until: 0 };
    entry.pending = fn().catch(() => null).then((value) => {
      entry.value = value;
      entry.until = Date.now() + ttl;
      entry.pending = null;
      return value;
    });
    this.cache.set(key, entry);
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value);
    return background ? entry.value : entry.pending;
  }
  async context(state, config, options = {}) {
    const id = state.thread?.id,
      now = options.now ?? Date.now();
    const data = this.threads.load(id);
    const ctx = mapState(state, data, config, now, options);
    const d = config.display,
      cwd = ctx.stdin.cwd;
    const paths = resolveUsagePaths({ read: d.externalUsagePath, write: d.externalUsageWritePath });
    const ask = createProbes({ cwd, usage: paths, argv: [] });
    const jobs = [];
    if (cwd && path.isAbsolute(cwd) && (config.gitStatus.enabled || config.jjStatus.enabled)) {
      const key = 'git:' + cwd + ':' + config.jjStatus.enabled + ':' + config.gitStatus.showFileStats;
      jobs.push(
        this.cached(key, 1800, async () => {
          const jj = config.jjStatus.enabled && (await getJjStatus(ask));
          const git =
            jj ||
            (config.gitStatus.enabled &&
              (await getGitStatus(ask, { lineDiffs: config.gitStatus.showFileStats })));
          return { git, tree: git && worktree(cwd) };
        }, options.interactive).then((v) => {
          ctx.gitStatus = v?.git || null;
          ctx.stdin.workspace.git_worktree = v?.tree;
        })
      );
    }
    if (cwd && path.isAbsolute(cwd) && d.showConfigCounts) {
      jobs.push(
        this.cached('env:' + cwd, 20000, async () => {
          const args = ['-I', path.join(import.meta.dirname, 'env_counts.py'), this.root, cwd];
          const { stdout } = await exec(process.env.CODEX_HUD_PYTHON || 'python3', args, {
            timeout: 1400,
            maxBuffer: 8192,
          });
          return JSON.parse(stdout);
        }, options.interactive).then((v) => Object.assign(ctx, v ?? {}))
      );
    }
    if (d.showMemoryUsage)
      jobs.push(ask(['memory']).then((v) => (ctx.memoryUsage = getMemoryUsage(readMemory(v.memory)))));
    if (options.extra && process.env.CODEX_HUD_ALLOW_EXTRA_CMD === '1')
      jobs.push(
        runExtraCmd(options.extra, 1100).then(
          (v) => (ctx.extraLabel = [ctx.extraLabel, clean(v, 100)].filter(Boolean).join(' · '))
        )
      );
    if (d.showUsage && paths.read) {
      const key = 'ext:' + paths.read,
        cached = this.cache.get(key);
      let snapshot = cached?.value;
      if (!cached || cached.until <= now) {
        snapshot = (await ask(['usage.read']))['usage.read'];
        this.cache.set(key, {
          value: snapshot,
          until: now + 1000 * (snapshot ? config.usage.cacheTtlSeconds : config.usage.failureCacheTtlSeconds),
        });
      }
      ctx.usageData = resolveUsage(config, ctx.usageData, snapshot, now);
    }
    if (
      paths.write &&
      !options.replay &&
      ctx.usageData &&
      ![paths.read, path.join(dir, 'config.json'), path.join(home, 'auth.json')].includes(paths.write)
    ) {
      const target = (await ask(['usage.target']))['usage.target'];
      const next = externalUsageSnapshot(target, ctx.usageData, now);
      if (next && (!target?.text || /"updated_at"/.test(target.text))) writeUsageSnapshot(paths.write, next);
    }
    if (
      !options.replay &&
      (d.showDailyCost || d.showWeeklyCost) &&
      validId(id) &&
      Number.isFinite(ctx.stdin.cost.total_cost_usd)
    ) {
      ctx.costTotals = getCostTotals(
        ctx.stdin,
        {
          sevenDayResetAt: ctx.usageData?.sevenDayResetAt,
          weeklyCostPeriod: d.weeklyCostPeriod,
          allowRoutedCost: d.showRoutedCost,
        },
        { dataDir: () => dir, now: () => now }
      );
    }
    let timer;
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 2000);
      }),
    ]);
    clearTimeout(timer);
    return ctx;
  }
}
