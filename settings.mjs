import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mergeConfig, mergeOverrides, configKeys, checkValue, loadConfigFiles } from './vendor/src/config.ts';

export const home = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
export const dir = path.join(home, 'hud');
export const file = path.join(dir, 'config.json');
export const lastFile = path.join(dir, 'config.previous.json');
export const extras = {
  'display.rowGap': [0, (v) => [0, 1].includes(v), '0 | 1'],
  'native.rows': [3, (v) => [1, 2, 3].includes(v), '1 | 2 | 3'],
  'native.width': [0, (v) => Number.isInteger(v) && v >= 0 && v <= 1000, '0 (auto) or columns'],
  'native.pageSeconds': [5, (v) => Number.isInteger(v) && v >= 1 && v <= 60, '1..60'],
  'display.showTraffic': [true, (v) => typeof v === 'boolean', 'boolean'],
  'display.showState': [true, (v) => typeof v === 'boolean', 'boolean'],
  'display.showCredits': [true, (v) => typeof v === 'boolean', 'boolean'],
  'display.showPlan': [true, (v) => typeof v === 'boolean', 'boolean'],
  'display.autocompactBuffer': ['enabled', (v) => ['enabled', 'disabled'].includes(v), 'enabled | disabled'],
  'usage.cacheTtlSeconds': [60, (v) => Number.isInteger(v) && v >= 0 && v <= 3600, '0..3600'],
  'usage.failureCacheTtlSeconds': [15, (v) => Number.isInteger(v) && v >= 0 && v <= 3600, '0..3600'],
};
export const keys = () => [
  ...configKeys(),
  ...Object.entries(extras).map(([key, [value, , accepts]]) => ({ key, default: value, accepts })),
];
export function check(key, value) {
  if (!Object.hasOwn(extras, key)) return checkValue(key, value);
  const [, valid, info] = extras[key];
  return valid(value) ? null : key + ' must be ' + info;
}
export function set(raw, key, value) {
  const problem = check(key, value);
  if (problem) throw new Error(problem);
  const [section, field] = key.split('.');
  if (field) (raw[section] ??= {})[field] = value;
  else raw[section] = value;
}
export const presets = {
  full: {
    lineLayout: 'expanded',
    language: 'zh-Hans',
    pathLevels: 1,
    gitStatus: {
      enabled: true,
      showDirty: true,
      showAheadBehind: true,
      showFileStats: true,
      showWorktree: true,
    },
    display: {
      rowGap: 0,
      showModel: true,
      showProject: true,
      showDuration: true,
      showSessionName: true,
      showContextBar: true,
      contextValue: 'both',
      showConfigCounts: true,
      showTools: true,
      showAgents: true,
      showTodos: true,
      showSkills: true,
      showMcp: true,
      showSpeed: true,
      showTokenBreakdown: true,
      showEffortLevel: true,
      effortFormat: 'text',
      showAgentEffort: true,
      showUsage: true,
      usageValue: 'remaining',
      sevenDayThreshold: 0,
      showResetLabel: false,
      timeFormat: 'both',
      hourCycle: 'h23',
      showCost: true,
      showCompactions: true,
      showTraffic: true,
      showState: true,
      toolNameMaxLength: 18,
      showCredits: true,
      showPlan: true,
      showCacheHitRate: true,
    },
  },
  essential: {
    lineLayout: 'expanded',
    gitStatus: { enabled: true, showDirty: true, showAheadBehind: false, showFileStats: false },
    display: {
      showModel: true,
      showProject: true,
      showDuration: true,
      showSessionName: false,
      showContextBar: true,
      contextValue: 'percent',
      showConfigCounts: false,
      showTools: true,
      showAgents: true,
      showTodos: true,
      showSpeed: false,
      showUsage: true,
      showSkills: false,
      showMcp: false,
      showTraffic: false,
      showState: true,
      showEffortLevel: true,
      usageValue: 'remaining',
      sevenDayThreshold: 0,
      timeFormat: 'relative',
      showCacheHitRate: false,
    },
  },
  minimal: {
    lineLayout: 'compact',
    gitStatus: { enabled: false },
    display: {
      showModel: true,
      showContextBar: true,
      showProject: false,
      showUsage: false,
      showDuration: false,
      showSessionName: false,
      showConfigCounts: false,
      showTools: false,
      showAgents: false,
      showTodos: false,
      showSpeed: false,
      showTraffic: false,
      showState: false,
      showPlan: false,
      showCredits: false,
      showAddedDirs: false,
    },
  },
};
export function preset(name, base = {}) {
  if (!Object.hasOwn(presets, name)) throw new Error('Unknown preset');
  const keep = {
    language: base.language || 'zh-Hans',
    colors: base.colors,
    usage: base.usage,
    native: base.native,
    display: {},
  };
  for (const [k, v] of Object.entries(base.display ?? {}))
    if (/Threshold$|^externalUsage|^autoCompact|^customLine|^providerName|^modelOverride/.test(k))
      keep.display[k] = v;
  return mergeOverrides(presets[name], JSON.parse(JSON.stringify(keep)));
}
export function configFor(raw) {
  const config = mergeConfig(raw);
  for (const [key, [def, valid]] of Object.entries(extras)) {
    const [section, field] = key.split('.'),
      v = raw[section]?.[field];
    (config[section] ??= {})[field] = valid(v) ? v : def;
  }
  return config;
}
export function settings() {
  const read = loadConfigFiles({ config: file, override: path.join(dir, 'override.json') });
  const raw = mergeOverrides(fs.existsSync(file) ? read.base : presets.full, read.override);
  for (const [key, [, valid, info]] of Object.entries(extras)) {
    const [s, k] = key.split('.');
    if (raw[s]?.[k] !== undefined && !valid(raw[s][k])) read.problems.push(key + ' must be ' + info);
  }
  return { ...read, base: fs.existsSync(file) ? read.base : presets.full, raw, config: configFor(raw) };
}
export function save(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { mode: 0o700, recursive: true });
  const tmp = filePath + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}
export function commit(raw) {
  const old = settings();
  if (old.baseUnreadable) throw new Error(old.baseUnreadable);
  save(lastFile, old.base);
  save(file, raw);
}
