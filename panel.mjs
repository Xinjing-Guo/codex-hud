import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';

function socketOK(p) {
  if (typeof p !== 'string' || !/^\/tmp\/codex-hud-[\w-]+\/panel\.sock$/.test(p)) return false;
  const parent = fs.lstatSync(path.dirname(p), { throwIfNoEntry: false });
  return parent?.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o077) === 0;
}

// The socket belongs to exactly one launcher. No transcript is sent to the pane.
export function attachPanel(file) {
  if (!file || !socketOK(file)) return null;
  let socket,
    width = 0;
  function connect() {
    if (socket && !socket.destroyed) return;
    width = 0;
    socket = net.createConnection(file);
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => {
      const n = Number(data.toString().trim().split('\n').at(-1));
      if (n > 12 && n < 10000) width = n;
    });
  }
  connect();
  return {
    ready() {
      connect();
      return width > 0 && socket.writable && !socket.connecting;
    },
    width: () => width,
    send(lines) {
      if (!socket.writable || socket.writableLength > 65536) return false;
      socket.write(JSON.stringify(lines.slice(0, 64)) + '\n');
      return true;
    },
    close() {
      socket?.destroy();
    },
  };
}

export function fitPanel(lines, height, now = Date.now()) {
  const h = Math.max(1, height);
  if (lines.length <= h) return lines;
  const body = lines.filter(Boolean);
  if (body.length <= h) {
    let room = h - body.length;
    return lines.filter((line) => line || room-- > 0);
  }
  const fixed = Math.min(2, h - 1);
  const slots = h - fixed;
  const pages = Math.ceil((body.length - fixed) / slots);
  const start = fixed + (Math.floor(now / 5000) % pages) * slots;
  return [...body.slice(0, fixed), ...body.slice(start, start + slots)];
}

// The TUI may spend several seconds starting the thread and discovering tools.
// Show actual local defaults meanwhile, never another thread's token or quota data.
export function startupLines(info, columns, windows = [], now = Date.now()) {
  if (!info) return ['正在连接 Codex…'];
  const model = [info.model, info.effort]
    .filter((s) => typeof s === 'string' && /^[\w.-]{1,40}$/.test(s)).join(' ');
  const size = Number.isSafeInteger(info.window) && info.window > 0
    ? (info.window % 1000 ? info.window : info.window / 1000 + 'k') : null;
  const top = ['本机配置', model, size ? '上下文 ' + size : null].filter(Boolean).join(' │ ');
  const env = [info.claudeMdCount + ' AGENTS.md', info.rulesCount + ' 规则', info.mcpCount + ' MCPs',
    info.hooksCount + ' 钩子'].join(' │ ');
  const fits = (s) => s.length + (s.match(/[^\x00-\x7F]/g) || []).length <= columns;
  const quotas = [];
  for (const [minutes, used, reset] of windows) {
    if (![300, 10080].includes(minutes) || !Number.isFinite(used) || used < 0 || used > 100 ||
        !Number.isSafeInteger(reset) || reset * 1000 <= now) continue;
    const d = new Date(reset * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const when = pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    const left = 100 - used;
    const value = (minutes === 10080 ? '本周' : '5h') + ' 剩余 ' + (left > 0 && left < 1 ? '<1' : Math.round(left)) + '%';
    quotas.push({ value, long: value + '（' + when + ' 重置）' });
  }
  const usage = ['long', 'value'].map((key) => quotas.map((q) => q[key]).join(' │ ')).find(fits);
  const first = [top, size && '配置窗口 ' + size, model].find((s) => s && fits(s));
  return [first, usage || '正在连接 Codex…', info.counts && env].filter((s) => s && fits(s));
}

export function showPanel(file, tmux, main) {
  if (!socketOK(file) || !process.env.TMUX_PANE || !/^%\d+$/.test(main)) throw new Error('Invalid HUD pane');
  let lines = [],
    previous = '',
    defaults,
    windows = [],
    lastUpdate = 0,
    windowHeight = 0;
  const clients = new Set();
  const pane = process.env.TMUX_PANE;
  const tm = (...args) => execFileSync(tmux, args, { encoding: 'utf8', timeout: 1000 }).trim();
  const width = () => Math.max(12, (process.stdout.columns || 90) - 4);
  const draw = () => {
    const h = process.stdout.rows || 3;
    let view = lines;
    if (!lastUpdate) view = startupLines(defaults, width(), windows);
    else if (Date.now() - lastUpdate > 6500) view = ['\x1b[2mCodex HUD · 等待会话数据…\x1b[0m'];
    view = fitPanel(view, h);
    const next =
      '\x1b[H' + view.map((s, i) => '\x1b[' + (i + 1) + ';1H\x1b[0m  ' + s + '\x1b[0m\x1b[K').join('') + '\x1b[J';
    if (next !== previous) {
      process.stdout.write(next);
      previous = next;
    }
  };
  const server = net.createServer((s) => {
    // Tool discovery and the active thread can have distinct MCP processes.
    clients.add(s);
    s.on('close', () => clients.delete(s));
    s.on('error', () => s.destroy());
    s.write(width() + '\n');
    let buffer = '';
    s.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 256000) return s.destroy();
      for (let pos; (pos = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, pos);
        buffer = buffer.slice(pos + 1);
        try {
          const data = JSON.parse(line);
          if (
            !Array.isArray(data) ||
            data.some(
              (x) => typeof x !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(x.replace(/\x1b\[[0-9;]*m/g, ''))
            )
          )
            continue;
          lines = data;
          lastUpdate = Date.now();
          windowHeight ||= Number(tm('display-message', '-p', '-t', pane, '#{window_height}'));
          const desired = Math.max(1, Math.min(lines.length, Math.max(1, windowHeight - 12), 18));
          if (desired !== process.stdout.rows) tm('resize-pane', '-t', pane, '-y', String(desired));
          draw();
        } catch {
          /* another frame follows */
        }
      }
    });
    s.setEncoding('utf8');
  });
  process.stdout.write('\x1b[?25l\x1b[2J');
  server.listen(file);
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const probe = ['-I', path.join(import.meta.dirname, 'env_counts.py'), home, process.cwd(), '--startup'];
  const python = process.env.CODEX_HUD_PYTHON || 'python3';
  execFile(python, probe, {
    timeout: 1600, maxBuffer: 8192,
  }, (err, stdout) => {
    if (err || lastUpdate) return;
    try {
      defaults = JSON.parse(stdout);
      draw();
      if (defaults.earlyUsage && process.env.CODEX_HUD_DEFAULT_LAUNCH === '1' &&
          process.env.CODEX_HUD_EARLY_USAGE !== '0') {
        const args = ['-I', path.join(import.meta.dirname, 'startup_quota.py'), home];
        execFile(python, args, { timeout: 4200, maxBuffer: 2048 }, (error, json) => {
          if (error || lastUpdate) return;
          try {
            const snapshot = JSON.parse(json);
            if (Array.isArray(snapshot) && snapshot.every(Array.isArray)) windows = snapshot;
            draw();
          } catch { /* Account info is optional. */ }
        });
      }
    } catch { /* The regular provider can still display the session. */ }
  });
  process.stdout.on('resize', () => {
    previous = '';
    windowHeight = 0;
    for (const client of clients) if (client.writable) client.write(width() + '\n');
    draw();
  });
  setInterval(() => {
    execFile(tmux, ['display-message', '-p', '-t', main, '#{pane_id} #{window_height}'], { timeout: 1200 }, (err, out) => {
      const [id, height] = out.trim().split(' ');
      if (err || id !== main) process.exit(0);
      windowHeight = Number(height);
    });
    draw();
  }, 1000);
  draw();
}
