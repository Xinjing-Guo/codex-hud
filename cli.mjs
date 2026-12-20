import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { file, home, settings, keys, set, configFor, preset, commit, lastFile } from './settings.mjs';
import { Adapter, mapState } from './adapter.mjs';
import { Events, validId } from './events.mjs';
import { nativeLines, fullLines, stripAnsi, toTree } from './render.mjs';
import { mergeOverrides } from './vendor/src/config.ts';
import { execFileSync } from 'node:child_process';

const [command, ...args] = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const plain = args.includes('--plain') || 'NO_COLOR' in process.env || !process.stdout.isTTY;
const format = (lines) => lines.map((s) => (plain ? stripAnsi(s) : s + '\x1b[0m')).join('\n');
const width = () =>
  Math.min(500, Math.max(20, Math.trunc(Number(value('--width')) || process.stdout.columns || 110)));
const adapter = new Adapter();

function example(config, now) {
  const log = new Events();
  log.start = new Date(now - 754000);
  log.current = true;
  log.lastAssistantResponseAt = new Date(now - 12000);
  log.total = { inputTokens: 34500, cacheReadTokens: 83400, cacheCreationTokens: 0, outputTokens: 4820 };
  log.last = { total_tokens: 91800, input_tokens: 91000, cached_input_tokens: 55000, output_tokens: 800 };
  log.samples = [{ ms: now, n: 1770, duration: 47000 }];
  log.lastTime = now;
  log.limits = { plan_type: 'plus' };
  log.todos = [
    { content: '整理输入', status: 'completed' },
    { content: '核对测试结果', status: 'in_progress' },
    { content: '更新说明', status: 'pending' },
  ];
  log.pending.set('a', {
    name: 'Edit',
    target: 'config.ts',
    status: 'running',
    startTime: new Date(now - 5000),
  });
  log.record('Read', '', 'completed', log.start, 5);
  log.record('Grep', '', 'completed', log.start, 2);
  log.agent(
    'check',
    { task_name: 'review', message: '检查边界条件', model: 'gpt-6', effort: 'high' },
    new Date(now - 45000)
  );
  log.skills = ['review'];
  log.mcp.set('docs', false);
  const state = {
    thread: {
      id: 'sample',
      name: '状态栏测试',
      agent: { state: 'working' },
      workspace: { cwd: '/demo/project' },
      model: { display_name: 'GPT-6.3-Astra', reasoning_level: 'high' },
      usage: { context: { context_window_size: 872000, used_tokens: 91800 } },
    },
    account: {
      rate_limits: [
        {
          limit_id: 'codex',
          primary_limit: { used_percent: 23, window_minutes: 300, resets_at: Math.floor(now / 1000) + 7300 },
          secondary_limit: {
            used_percent: 42,
            window_minutes: 10080,
            resets_at: Math.floor(now / 1000) + 220000,
          },
        },
      ],
    },
  };
  return {
    ...mapState(state, { log, meta: {}, children: [] }, config, now),
    gitStatus: { branch: 'main', isDirty: true, ahead: 1, behind: 0 },
    claudeMdCount: 2,
    rulesCount: 1,
    mcpCount: 2,
    hooksCount: 4,
  };
}
function preview(config) {
  const now = Date.now(),
    ctx = example(config, now);
  console.log('示例数据 · ' + (args.includes('--native') ? '原生页脚' : '展开视图'));
  console.log(format((args.includes('--native') ? nativeLines : fullLines)(ctx, width(), now)));
}
async function live(watch) {
  const id = value('--thread') ?? process.env.CODEX_THREAD_ID ?? adapter.threads.latest();
  if (!validId(id)) throw new Error('找不到会话，请用 --thread 指定会话 ID。');
  const once = async () => {
    const cfg = settings().config;
    const ctx = await adapter.context({ thread: { id } }, cfg, { replay: true, extra: value('--extra-cmd') });
    const log = adapter.threads.logs.get(id);
    if (!log?.file) throw new Error('没有找到这条会话的本地记录。');
    const lines = (args.includes('--native') ? nativeLines : fullLines)(ctx, width());
    const stamp = log.limitTime
      ? new Date(log.limitTime).toLocaleString('zh-CN', { hour12: false })
      : '无快照';
    const header = '会话 ' + id.slice(-8) + ' · 额度记录于 ' + stamp + (log.loading ? ' · 正在读取历史' : '');
    if (watch && process.stdout.isTTY) process.stdout.write('\x1b[H\x1b[2J');
    console.log(header + '\n' + format(lines));
  };
  if (watch && process.stdout.isTTY) {
    process.stdout.write('\x1b[?1049h\x1b[?25l');
    process.on('exit', () => process.stdout.write('\x1b[?25h\x1b[?1049l'));
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
  }
  do {
    await once();
    if (watch) await new Promise((r) => setTimeout(r, 1000));
  } while (watch);
}
function change(raw, assignment) {
  const i = assignment.indexOf('=');
  if (i <= 0) throw new Error('格式为 display.showTools=true');
  const key = assignment.slice(0, i).trim();
  let v = assignment.slice(i + 1).trim();
  try {
    v = JSON.parse(v);
  } catch {}
  set(raw, key, v);
}
async function configure() {
  const loaded = settings();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let raw = structuredClone(loaded.base);
    const name = (await rl.question('预设 full / essential / minimal，回车保留现有配置 > ')).trim();
    if (name) raw = preset(name, raw);
    const layout = (await rl.question('布局 expanded / compact，回车保留 > ')).trim();
    if (layout) set(raw, 'lineLayout', layout);
    const git = (await rl.question('Git off / branch / detail，回车保留 > ')).trim();
    if (git && ['off', 'branch', 'detail'].includes(git))
      Object.assign((raw.gitStatus ??= {}), {
        enabled: git !== 'off',
        showDirty: true,
        showAheadBehind: git === 'detail',
        showFileStats: git === 'detail',
      });
    for (const [k, label] of Object.entries({
      showTools: '工具',
      showAgents: '子代理',
      showTodos: '待办',
      showSessionName: '会话名',
      showDuration: '时长',
      showConfigCounts: '配置统计',
      showSpeed: '输出速度',
      showUsage: '额度',
      showTraffic: '上下行用量',
    })) {
      const value = await rl.question(
        label + ' y/n，回车保留' + (configFor(raw).display[k] ? '开启' : '关闭') + ' > '
      );
      if (/^[yn]$/i.test(value.trim())) set(raw, 'display.' + k, value.trim().toLowerCase() === 'y');
    }
    preview(configFor(mergeOverrides(raw, loaded.override)));
    const yes = await rl.question('保存以上设置？[y/N] ');
    if (/^y(?:es)?$/i.test(yes.trim())) {
      commit(raw);
      console.log('已保存到 ' + file);
    }
  } finally {
    rl.close();
  }
}
function diagnosis() {
  const s = settings();
  const tree = toTree(nativeLines(example(s.config, Date.now()), 90));
  const report = {
    node: process.versions.node,
    renderer: 'claude-hud 0.23.0',
    schemaKeys: keys().length,
    layout: s.config.lineLayout,
    rows: s.config.native.rows,
    configIssues: s.problems.map((x) => x.split(' must')[0]),
    frameBytes: Buffer.byteLength(JSON.stringify(tree)),
    sessionIndex: fs.existsSync(path.join(home, 'state_5.sqlite')),
    provider: fs.existsSync(path.join(import.meta.dirname, 'provider.mjs')),
  };
  if (command === 'doctor') {
    try {
      report.codex = execFileSync('codex', ['--version'], { encoding: 'utf8', timeout: 3000 }).trim();
    } catch {
      report.codex = 'unavailable';
    }
    console.log(file);
  }
  console.log(JSON.stringify(report, null, 2));
  if (s.problems.length) process.exitCode = 1;
}
async function main() {
  switch (command) {
    case 'configure':
      return configure();
    case 'doctor':
    case 'report':
      return diagnosis();
    case 'live':
    case 'replay':
      return live(false);
    case 'watch':
      return live(true);
    case 'schema':
      console.log(
        JSON.stringify(
          keys().filter((k) => !args[0] || k.key.toLowerCase().includes(args[0].toLowerCase())),
          null,
          2
        )
      );
      return;
    case 'config':
      console.log(JSON.stringify(settings().config, null, 2));
      return;
    case 'undo': {
      if (!fs.existsSync(lastFile)) throw new Error('没有可撤销的设置。');
      commit(JSON.parse(fs.readFileSync(lastFile, 'utf8')));
      console.log('已恢复上一次设置。');
      return;
    }
    case 'preset':
    case 'preview':
    case 'set': {
      const current = settings(),
        raw = command === 'preset' ? preset(args[0], current.base) : structuredClone(current.base);
      if (command === 'set' && !args.some((x) => x.includes('=')))
        throw new Error('缺少设置项，例如 display.showTools=true');
      for (const arg of args) if (!arg.startsWith('--') && arg.includes('=')) change(raw, arg);
      preview(configFor(mergeOverrides(raw, current.override)));
      if (command !== 'preview' && !args.includes('--dry-run')) {
        commit(raw);
        console.log('已保存到 ' + file);
      }
      return;
    }
    default:
      console.log(
        'codex-hud preview [--native] [--width 80] [display.showTools=false]\n' +
          'codex-hud live | watch [--thread ID] [--native]\n' +
          'codex-hud init\n' +
          'codex-hud [full | native] [resume | 其他 Codex 参数]\n' +
          'codex-hud configure | config | schema [关键词] | doctor | report | undo\n' +
          'codex-hud preset full|essential|minimal [--dry-run]\n' +
          'codex-hud set display.contextValue=tokens [--dry-run]'
      );
  }
}
main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
