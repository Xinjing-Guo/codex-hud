import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startupLines } from '../panel.mjs';
import { Adapter } from '../adapter.mjs';
import { check, configFor, presets } from '../settings.mjs';
import { visibleWidth } from '../render.mjs';

const defaults = {
  model: 'gpt-6.3-astra', effort: 'xhigh', window: 872000,
  counts: true, claudeMdCount: 1, rulesCount: 1, mcpCount: 2, hooksCount: 4,
};
const now = Date.UTC(2026, 11, 20);
const future = now / 1000 + 3600;

test('full mode has no empty rows by default and preserves the wider spacing option', () => {
  assert.equal(configFor(presets.full).display.rowGap, 0);
  assert.equal(configFor({ display: { rowGap: 1 } }).display.rowGap, 1);
  assert.ok(check('display.rowGap', 2));
});

test('startup distinguishes configured context from live usage and rejects stale limits', () => {
  const first = startupLines(defaults, 100, [], now).join('\n');
  assert.match(first, /本机配置.*gpt-6.3-astra.*872k/);
  assert.doesNotMatch(first, /%|0\/872/);
  const live = startupLines(defaults, 100, [[10080, 8, future], [300, 54, future]], now);
  assert.match(live.join(' '), /本周 剩余 92%.*5h 剩余 46%/);
  assert.equal(live.length, 3);
  const invalid = [[10080, -1, future], [300, 22, now / 1000], [20, 11, future]];
  assert.equal(startupLines(defaults, 100, invalid, now).join('\n'), first);
  for (const width of [20, 42, 60, 78, 100]) {
    const view = startupLines(defaults, width, [[10080, 8, future]], now);
    assert.ok(view.length && view.every((s) => visibleWidth(s) <= width), view.join('\n'));
  }
  assert.ok(!startupLines({ ...defaults, model: '\x1b[31mspoof' }, 100).join('').includes('spoof'));
});

test('local quota probe uses the Codex bucket and excludes non-window account fields', () => {
  const script = path.resolve(import.meta.dirname, '../startup_quota.py');
  const code = `import json,runpy,sys,time
f=runpy.run_path(sys.argv[1])['usage']
q={'usedPercent':8,'windowDurationMins':10080,'resetsAt':int(time.time())+1200}
s={'limitId':'codex','primary':q,'secondary':dict(q,resetsAt=1),'credits':{'balance':42}}
print(json.dumps([f({'rateLimitsByLimitId':{'codex':s}}),f({'rateLimits':dict(s,limitId='other')})]))`;
  const [weekly, other] = JSON.parse(execFileSync('python3', ['-I', '-c', code, script]));
  assert.equal(weekly.length, 1);
  assert.deepEqual(weekly[0].slice(0, 2), [10080, 8]);
  assert.equal(weekly[0].length, 3);
  assert.deepEqual(other, []);
});

test('interactive frames do not wait for project probes and share outstanding work', async () => {
  const adapter = new Adapter();
  let resolve, count = 0;
  const fn = () => { count++; return new Promise((done) => { resolve = done; }); };
  assert.equal(await adapter.cached('project', 5000, fn, true), undefined);
  assert.equal(await adapter.cached('project', 5000, fn, true), undefined);
  const ready = adapter.cached('project', 5000, fn);
  resolve('main');
  assert.equal(await ready, 'main');
  assert.equal(await adapter.cached('project', 5000, fn, true), 'main');
  assert.equal(count, 1);
});
