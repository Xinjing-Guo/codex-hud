import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const run = (file, args, options) => execFileSync(file, args, { encoding: 'utf8', ...options });

function checkout(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hud launch '));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const file of ['codex-hud', 'full.sh']) fs.copyFileSync(path.join(root, file), path.join(base, file));
  const bin = path.join(base, 'mock codex');
  fs.writeFileSync(bin, '#!/bin/bash\nprintf "%s\\0" "$@"\n', { mode: 0o700 });
  const env = { ...process.env, CODEX_HUD_CODEX: bin, CODEX_HOME: base, HOME: base };
  return { base, env, launcher: path.join(base, 'codex-hud') };
}

test('shell aliases support checkout paths with spaces and preserve arguments', (t) => {
  const { env, launcher } = checkout(t);
  const aliases = run(launcher, ['init'], { env });
  const script = "shopt -s expand_aliases\n" + aliases + 'codex exec "two words" "test;"';
  assert.equal(run('bash', ['--norc', '-c', script], { env }), 'exec\0two words\0test;\0');
});

test('no TTY passes through even for an interactive command, with no config writes', (t) => {
  const { env, launcher, base } = checkout(t);
  const before = fs.readdirSync(base);
  assert.equal(run(launcher, ['full', 'resume', 'a b'], { env }), 'resume\0a b\0');
  assert.deepEqual(fs.readdirSync(base), before);
});

test('the public entry point advertises the MCP status line without an installed user config', (t) => {
  const { env } = checkout(t);
  const proc = spawnSync(path.join(root, 'codex-hud'), ['serve', '--native'], {
    env, encoding: 'utf8', input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
  });
  assert.equal(proc.status, 0, proc.stderr);
  const [tool] = JSON.parse(proc.stdout).result.tools;
  assert.equal(tool._meta['openai/ui'].entrypoints[0].type, 'statusline');
});
