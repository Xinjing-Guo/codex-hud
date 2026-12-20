import fs from 'node:fs';
import tty from 'node:tty';
import readline from 'node:readline';
import { attachPanel } from './panel.mjs';

const uri = 'ui://weekly-hud/footer';
const tool = {
  name: 'statusline',
  title: 'Codex HUD · Claude HUD',
  description: 'Show Codex model, context, quota, project and current activity in the terminal footer.',
  inputSchema: { type: 'object', properties: {} },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};
// Discovery also runs in background servers which may never render a frame.
// Keep TypeScript, SQLite and all project probes off that startup path.
let runtime;
async function loadRuntime() {
  const [{ Adapter }, { settings }, renderer] = await Promise.all([
    import('./adapter.mjs'), import('./settings.mjs'), import('./render.mjs'),
  ]);
  return { adapter: new Adapter(), settings, ...renderer };
}
const argv = process.argv.slice(2);
const parameter = (key) => (argv.includes(key) ? argv[argv.indexOf(key) + 1] : undefined);
const panel = argv.includes('--native') ? null : attachPanel(parameter('--panel'));
const extra = parameter('--extra-cmd');
let terminal,
  inline = false,
  lastGood;
try {
  const base = '/proc/' + process.ppid;
  inline = fs
    .readFileSync(base + '/cmdline', 'utf8')
    .split('\0')
    .includes('--no-alt-screen');
  const target = fs.readlinkSync(base + '/fd/0');
  if (/^\/dev\/(?:pts\/\d+|tty\d*)$/.test(target)) {
    const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
    terminal = new tty.WriteStream(fd);
  }
} catch {
  /* Remote app servers have no controlling terminal. */
}

async function render(state) {
  if (process.env.CODEX_HUD_DISABLE === '1') return null;
  const { settings, adapter, fullLines, nativeLines, toTree } = await (runtime ??= loadRuntime());
  const loaded = settings();
  if (!loaded.baseUnreadable) lastGood = loaded.config;
  const cfg = lastGood ?? loaded.config;
  const ctx = await adapter.context(state, cfg, { extra, interactive: true });
  if (loaded.problems.length) ctx.extraLabel = [ctx.extraLabel, '⚠ HUD config'].filter(Boolean).join(' · ');
  if (panel?.ready()) {
    const lines = fullLines(ctx, panel.width());
    if (panel.send(lines)) return null;
  }
  terminal?._refreshSize();
  const width = cfg.native.width || (terminal?.columns ? terminal.columns - 5 : 90);
  return toTree(nativeLines(ctx, width, Date.now(), inline ? 1 : 3));
}

async function rpc(method, p) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'weekly-hud', version: '2.0.0' },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: [tool] };
    case 'tools/call':
      if (p.name !== tool.name) break;
      return { content: [{ type: 'text', text: 'Codex HUD · ' + uri }] };
    case 'resources/list':
      return { resources: [{ name: 'footer', uri, mimeType: 'application/json' }] };
    case 'resources/templates/list':
      return { resourceTemplates: [] };
    case 'resources/read': {
      if (p.uri !== uri) break;
      const state = p._meta?.['com.openai/codex-statusline-state'] ?? {};
      let tree;
      try {
        tree = await render(state);
      } catch {
        tree = { type: 'text', props: { maxLines: 1 }, children: ['Codex HUD · ⚠ codex-hud doctor'] };
      }
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(tree) }] };
    }
    default:
      throw { code: -32601, message: 'Method not found' };
  }
  throw { code: -32602, message: 'Invalid parameters' };
}

for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const reply = { jsonrpc: '2.0', id: null };
  try {
    const req = JSON.parse(line);
    if (!req || typeof req.method !== 'string') throw { code: -32600, message: 'Invalid request' };
    if (!Object.hasOwn(req, 'id')) continue;
    reply.id = req.id;
    reply.result = await rpc(req.method, req.params ?? {});
  } catch (err) {
    reply.error =
      err instanceof SyntaxError
        ? { code: -32700, message: 'Parse error' }
        : Number.isInteger(err.code)
          ? err
          : { code: -32603, message: 'Internal error' };
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
}
panel?.close();
terminal?.destroy();
