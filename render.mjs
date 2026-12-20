import {
  modelBadge,
  projectParts,
  sessionNamePart,
  durationPart,
  speedPart,
  costPart,
} from './vendor/src/render/parts.ts';
import { renderLines } from './vendor/src/render/index.ts';
import { setLanguage } from './vendor/src/i18n/index.ts';
import { stripAnsi, visibleWidth, truncateToWidth, wrapToWidth } from './vendor/src/render/ansi.ts';
import { label, cyan, green, yellow, magenta, RESET } from './vendor/src/render/colors.ts';
import { createFrame } from './vendor/src/render/frame.ts';
import { contextUsage } from './vendor/src/render/derive.ts';
import { formatContextValue } from './vendor/src/utils/format.ts';
import { elementLine } from './vendor/src/render/expanded.ts';
import { gitFilesLine } from './vendor/src/render/vcs.ts';
import { sanitizeDisplayText } from './vendor/src/utils/sanitize.ts';

const human = (n) =>
  n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n));
const cleanOsc = (line) => line.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
const join = (arr) => arr.filter(Boolean).join(' │ ');
const rows = (line, width) =>
  line
    ? cleanOsc(line)
        .split('\n')
        .flatMap((s) => wrapToWidth(s, width))
    : [];

function traffic(ctx) {
  const total = ctx.transcript.sessionTokens;
  if (!ctx.config.display.showTraffic || !total) return '';
  const n = total.inputTokens + total.cacheCreationTokens;
  return (
    cyan('↑' + human(n)) +
    ' ' +
    green('↓' + human(total.outputTokens)) +
    (ctx.trafficRate > 0 ? label(' · ' + human(ctx.trafficRate) + '/min', ctx.config.colors) : '')
  );
}
export function fullLines(ctx, width, now = Date.now()) {
  setLanguage(ctx.config.language);
  const lines = renderLines(ctx, width, now);
  const main = mainAgent(ctx, now);
  if (main && ctx.config.elementOrder.includes('agents')) {
    const where = lines.findIndex((s) => /^[◐◑◒◓✓✗▸]/.test(stripAnsi(s)));
    lines.splice(where < 0 ? lines.length : where, 0, main);
  }
  const flow = traffic(ctx);
  if (flow) {
    const index = lines.findIndex((s) => /AGENTS\.md|MCPs|hooks|钩子/.test(stripAnsi(s)));
    if (index >= 0 && visibleWidth(lines[index]) + 3 + visibleWidth(flow) <= width)
      lines[index] = join([lines[index], flow]);
    else lines.push(...rows(flow, width));
  }
  const fitted = lines.map((s) => truncateToWidth(cleanOsc(s), width));
  if (!ctx.config.display.rowGap || ctx.config.lineLayout === 'compact') return fitted;
  const spaced = [];
  for (const line of fitted) {
    const plain = stripAnsi(line);
    const prior = stripAnsi(spaced.at(-1) || '');
    if (
      spaced.length &&
      !plain.startsWith('─') &&
      !prior.startsWith('─') &&
      !/^(?:✓ (?:Skills|MCPs)|(?:缓存命中|Cache hit|本周|Weekly|用量|Usage) )/.test(plain)
    )
      spaced.push('');
    spaced.push(line);
  }
  return spaced;
}

function meters(ctx, width, now, order) {
  const isChinese = ctx.config.language.startsWith('zh');
  const candidates = [
    {},
    { timeFormat: 'relative' },
    { timeFormat: 'relative', showTokenBreakdown: false },
    { timeFormat: 'relative', showTokenBreakdown: false, usageBarEnabled: false },
    { timeFormat: 'relative', showTokenBreakdown: false, usageCompact: true, showContextBar: false },
  ];
  let result = '';
  for (const overrides of candidates) {
    const config = { ...ctx.config, display: { ...ctx.config.display, ...overrides } };
    const f = createFrame({ ...ctx, config }, width, now);
    result = join(order.map((k) => elementLine(f, k)));
    if (visibleWidth(result) <= width) return result;
  }
  const f = createFrame(ctx, width, now);
  const data = ctx.usageData;
  const left = ctx.config.display.usageValue === 'remaining';
  const pieces = [];
  if (order.includes('context')) {
    const c = ctx.stdin.context_window;
    const value =
      c?.used_percentage == null && !ctx.transcript.contextTokens
        ? '--'
        : formatContextValue(contextUsage(f), ctx.config.display.contextValue);
    pieces.push((isChinese ? '上下文 ' : 'Ctx ') + value);
  }
  if (data && order.includes('usage') && ctx.config.display.showUsage) {
    for (const [window, v] of [
      ['7d', data.sevenDay],
      ['5h', data.fiveHour],
    ]) {
      if (v == null) continue;
      const pct = left ? 100 - v : v;
      pieces.push(
        window +
          (left ? (isChinese ? '余' : ' left ') : ' ') +
          (pct > 0 && pct < 1 ? '<1' : Math.round(pct)) +
          '%'
      );
    }
  }
  return truncateToWidth(join(pieces) || result, width);
}

function mainAgent(ctx, now) {
  const a = ctx.agent;
  if (!ctx.config.display.showAgents || !ctx.config.display.showState || !a || a.state === 'ready') return '';
  const zh = ctx.config.language.startsWith('zh');
  const state = zh
    ? { working: '执行中', thinking: '思考中', starting: '启动中', waiting: '等待中' }[a.state] || '运行中'
    : a.state;
  const secs = a.startedAt ? Math.max(0, Math.floor((now - a.startedAt) / 1000)) : 0;
  const duration = secs >= 60 ? Math.floor(secs / 60) + 'm ' + (secs % 60) + 's' : secs + 's';
  const glyph = '◐◓◑◒'[Math.floor(now / 1000) % 4];
  return (
    yellow(glyph) +
    ' ' +
    magenta(zh ? '主代理' : 'Agent') +
    ' ' +
    state +
    (a.startedAt ? ' ' + label(duration, ctx.config.colors) : '')
  );
}

// Keep the active agent's elapsed time visible even if its assignment is long.
function fitActivity(s, width) {
  if (!s || width <= 0) return '';
  if (visibleWidth(s) <= width) return s;
  const tail = stripAnsi(s).match(/ \([^()]{1,18}\)$/)?.[0] ?? '';
  return tail && width > visibleWidth(tail) + 10
    ? truncateToWidth(s, width - visibleWidth(tail)) + tail
    : truncateToWidth(s, width);
}

function spacedFooter(ctx, width, now, page, order, tool, parts) {
  const cfg = ctx.config,
    d = cfg.display,
    zh = cfg.language.startsWith('zh');
  const f = createFrame(ctx, width, now);
  const gaugeKeys = order.filter((k) => k === 'context' || k === 'usage');
  const model = order.includes('project') && d.showModel ? modelBadge(f) : '';
  const gap = '   ';
  const badge =
    visibleWidth(model) <= width - 60
      ? model
      : model && visibleWidth(model.split(' | ')[0]) + 1 <= width - 54
        ? model.split(' | ')[0] + (model.includes(' | ') ? ']' + RESET : '')
        : '';
  const space = width - (badge ? visibleWidth(badge) + 3 : 0);
  const health = meters(ctx, space, now, gaugeKeys);
  const top = [badge, health].filter(Boolean).join(gap);
  if (!health || !top) return null;
  const agentLines = order.includes('agents')
    ? (elementLine(f, 'agents') || '').split('\n').filter(Boolean)
    : [];
  const active = agentLines.filter((x) => /^[◐◑◒◓]/.test(stripAnsi(x)));
  const agents = active.length ? active : agentLines;
  const todo = order.includes('todos') && elementLine(f, 'todos');
  const agent = agents.length ? agents[Math.floor(now / 3000) % agents.length] : '';
  const main = mainAgent(ctx, now);
  const current = agent || (todo && page % 2 === 0 ? todo : main);
  const toolsOn = order.includes('tools') && d.showTools;
  const prefix = label(zh ? '工具 ' : 'Tools ', cfg.colors);
  const toolParts = tool ? tool.split(' | ') : [];
  const leftLimit = current
    ? Math.min(Math.floor(width * 0.48), Math.max(20, width - visibleWidth(current) - 3))
    : Math.floor(width * 0.58);
  const chosen = [];
  for (const piece of toolParts) {
    if (chosen.length && visibleWidth(prefix + chosen.concat(piece).join(gap)) > leftLimit) break;
    chosen.push(piece);
  }
  const state = toolsOn
    ? truncateToWidth(prefix + (chosen.join(gap) || label(zh ? '等待调用' : 'idle', cfg.colors)), leftLimit)
    : '';
  const free = width - (state ? visibleWidth(state) + 3 : 0);
  const focus = fitActivity(current, free);
  const rest = free - (focus ? visibleWidth(focus) + 3 : 0);
  const extra = [];
  if (!badge && model) extra.push(model);
  if (order.includes('project')) {
    const info = projectParts(f, 'expanded').map(cleanOsc);
    extra.push(...info, sessionNamePart(f), durationPart(f), speedPart(f), costPart(f));
  }
  if (todo && todo !== focus) extra.unshift(todo);
  extra.push(...parts.filter((p) => p && !/^[◐◑◒◓▸]|^\+\d+ more/.test(stripAnsi(p))));
  if (d.showUsage && ctx.usageData?.sevenDayResetAt && !/\d+[:：]\d+/.test(stripAnsi(health))) {
    const date = ctx.usageData.sevenDayResetAt;
    const pad = (n) => String(n).padStart(2, '0');
    extra.push(
      label(
        (zh ? '重置 ' : 'Reset ') +
          pad(date.getMonth() + 1) +
          '/' +
          pad(date.getDate()) +
          ' ' +
          pad(date.getHours()) +
          ':' +
          pad(date.getMinutes()),
        cfg.colors
      )
    );
  }
  const pool =
    rest >= 12
      ? [...new Set(extra.filter(Boolean))]
          .flatMap((s) => rows(s, rest))
          .filter((s) => stripAnsi(s).trim() && !stripAnsi(s).includes('...'))
      : [];
  const suffix = !agent && pool.length ? pool[page % pool.length] : '';
  const bottom = [state, focus, suffix].filter(Boolean).join(gap);
  return bottom ? [top, '', bottom] : [top];
}

// Codex 0.179 caps the footer at three rows (one without the alternate screen).
// Keep the gauges visible. Paginate overflow in the remaining space.
export function nativeLines(ctx, columns, now = Date.now(), cap = 3) {
  const cfg = ctx.config;
  setLanguage(cfg.language);
  const width = Math.max(
    12,
    Math.min(512, cfg.forceMaxWidth && cfg.maxWidth ? Math.min(cfg.maxWidth, columns) : columns)
  );
  const count = Math.min(cap, cfg.native.rows);
  const page = Math.floor(now / (1000 * cfg.native.pageSeconds));
  if (cfg.lineLayout === 'compact') {
    const all = fullLines(ctx, width, now);
    if (all.length <= count) return all;
    if (count === 1) return [all[page % all.length]];
    return [all[0], ...rotate(all.slice(1), count - 1, page)];
  }
  const f = createFrame(ctx, width, now);
  const order = cfg.elementOrder;
  const gaugeKeys = order.filter((k) => k === 'context' || k === 'usage');
  const health = meters(
    ctx,
    count === 1 && ctx.transcript.tools.length && cfg.display.showTools
      ? Math.min(width, Math.max(30, width - 23))
      : width,
    now,
    gaugeKeys
  );
  const project = order.includes('project') ? rows(elementLine(f, 'project'), width) : [];
  const about = project.shift();
  const flow = traffic(ctx);
  const extra = [];
  const details = [...order.filter((k) => !['context', 'usage', 'project'].includes(k))];
  for (const k of ['sessionTokens', 'compactions']) if (!details.includes(k)) details.push(k);
  const active = ['agents', 'todos'];
  const linesFor = (k) => rows(elementLine(f, k), width);
  const activity = details.filter((k) => active.includes(k)).flatMap(linesFor);
  const tools = details.includes('tools') ? linesFor('tools') : [];
  const tool = tools.shift();
  const restTools = [];
  const toolPrefix = label(cfg.language.startsWith('zh') ? '工具 ' : 'Tools ', cfg.colors);
  const other = details.filter((k) => !active.includes(k) && k !== 'tools').flatMap(linesFor);
  // A task and running agent take precedence over historical counts.
  const current = activity.filter((s) => /^[◐◑◒◓▸]/.test(stripAnsi(s)));
  const primary = activity.filter((s) => !current.includes(s));
  const parts = [
    ...current,
    ...primary,
    ...tools,
    flow,
    ...project,
    ...other,
    ...rows(gitFilesLine(f), width),
  ].filter(Boolean);
  if (count === 3 && cfg.display.rowGap) {
    const spaced = spacedFooter(ctx, width, now, page, order, tool, [
      flow,
      ...other,
      ...tools,
      ...rows(gitFilesLine(f), width),
    ]);
    if (spaced) return spaced;
  }
  // Tool activity stays fixed; only the remaining columns cycle through secondary details.
  const limit = parts.length && width > 46 ? Math.floor(width * 0.6) : width;
  const shown = [];
  for (const part of tool?.split(' | ') ?? []) {
    if (shown.length && visibleWidth(toolPrefix + [...shown, part].join(' | ')) > limit) {
      restTools.push(part);
    } else shown.push(part);
  }
  if (restTools.length) {
    const more = restTools.filter((s) => !/^\+\d+ more$/.test(stripAnsi(s)));
    if (more.length) parts.push(more.join(' | '));
  }
  const pinnedTool = tool && truncateToWidth(toolPrefix + shown.join(' | '), limit);
  const tailWidth = tool ? Math.max(0, width - visibleWidth(pinnedTool) - 3) : width;
  for (const part of tailWidth >= 10 ? parts : []) {
    const prev = extra.at(-1);
    if (prev && visibleWidth(prev) + 3 + visibleWidth(part) <= tailWidth)
      extra[extra.length - 1] = join([prev, part]);
    else extra.push(...rows(part, Math.max(1, tailWidth)));
  }
  // Keep agent activity visible even on the three-line fallback with no spacer.
  const agentRows = current.filter((s) => /^[◐◑◒◓]/.test(stripAnsi(s)));
  const actor = order.includes('agents') && mainAgent(ctx, now);
  const urgent = agentRows.length
    ? agentRows[Math.floor(now / 3000) % agentRows.length]
    : current.length && page % 2 === 0
      ? current[Math.floor(page / 2) % current.length]
      : actor;
  const side = urgent
    ? fitActivity(urgent, tailWidth)
    : extra[(current.length ? Math.floor(page / 2) : page) % extra.length];
  const detail = tool ? [join([pinnedTool, tailWidth >= 10 ? side : null])] : urgent ? [side] : rotate(extra, 1, page);
  if (count === 1) {
    if (health) {
      const small = tool ? [pinnedTool] : [about, ...extra].filter(Boolean);
      const free = width - visibleWidth(health) - 3;
      return [
        free >= 10 && small.length
          ? join([health, truncateToWidth(small[page % small.length], free)])
          : health,
      ];
    }
    return tool ? [pinnedTool] : rotate([about, ...extra].filter(Boolean), 1, page);
  }
  const fixed = order.indexOf('project') > order.indexOf(gaugeKeys[0]) ? [health, about] : [about, health];
  const pinned = fixed.filter(Boolean);
  if (pinned.length === count && detail.length) {
    return [health, ...(tool ? detail : rotate([about, ...extra].filter(Boolean), count - 1, page))];
  }
  const slots = count - pinned.length;
  const last =
    slots === 1
      ? detail
      : tool
        ? [
            pinnedTool,
            ...rotate(
              parts.flatMap((s) => rows(s, width)),
              slots - 1,
              page
            ),
          ]
        : rotate(extra, slots, page);
  if (order.findIndex((k) => active.includes(k)) === 0) return [...last, ...pinned];
  return [...pinned, ...last];
}
function rotate(list, n, page) {
  if (list.length <= n) return list;
  if (n <= 0) return [];
  return Array.from({ length: n }, (_, i) => list[(page * n + i) % list.length]);
}

const colors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const hex = (arr) => '#' + arr.map((n) => n.toString(16).padStart(2, '0')).join('');
function colorOf(code) {
  const [c, kind, x, y, z] = code.split(';').map(Number);
  if (c === 2) return 'status-metadata';
  if (c >= 30 && c <= 37) return colors[c - 30];
  if (c >= 90 && c <= 97) return colors[c - 90];
  if (c !== 38) return null;
  if (kind === 2 && [x, y, z].every((n) => Number.isInteger(n) && n >= 0 && n < 256)) return hex([x, y, z]);
  if (kind === 5 && x >= 0 && x < 256) {
    if (x < 16) return colors[x % 8];
    if (x >= 232) return hex(Array(3).fill((x - 232) * 10 + 8));
    const k = x - 16;
    return hex([Math.floor(k / 36), Math.floor(k / 6) % 6, k % 6].map((i) => (i === 0 ? 0 : 55 + 40 * i)));
  }
  return null;
}
function textLine(line) {
  const pieces = cleanOsc(line).split(/\x1b\[([0-9;]*)m/);
  const children = [];
  let color = null;
  for (let i = 0; i < pieces.length; i++) {
    if (i % 2) {
      color = colorOf(pieces[i]);
      continue;
    }
    const s = sanitizeDisplayText(pieces[i]);
    if (!s) continue;
    if (!color) children.push(s);
    else children.push({ type: 'text', props: { color }, children: [s] });
  }
  return { type: 'text', props: { maxLines: 1 }, children };
}
export function toTree(lines) {
  if (!lines.length) return null;
  const spaced = lines.length === 3 && lines[1] === '';
  const content = spaced ? [lines[0], lines[2]] : lines.slice(0, 3);
  const tree = { type: 'col', props: { gap: spaced ? 1 : 0 }, children: content.map(textLine) };
  const size = Buffer.byteLength(JSON.stringify(tree));
  const nodes = tree.children.reduce(
    (n, c) => n + 1 + c.children.reduce((k, x) => k + (typeof x === 'string' ? 1 : 2), 0),
    1
  );
  if (nodes > 256 || size > 60000) {
    for (const [i, row] of tree.children.entries())
      row.children = [sanitizeDisplayText(stripAnsi(content[i])).slice(0, 900)];
  }
  return tree;
}
export { stripAnsi, visibleWidth, RESET };
