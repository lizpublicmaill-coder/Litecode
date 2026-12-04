'use strict';
// Website preview. Previewed code is untrusted, so each preview gets its own origin
// (<random>.preview.localhost:<port>): it cannot read LiteCode's cookies or call its API.
//   static  - serves a folder inside the workspace (GET/HEAD only, no dotfiles, no escaping the folder)
//   port    - proxies a dev server running on this machine (Vite, Next, etc.), including hot-reload websockets
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const MIME = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.wasm': 'application/wasm', '.map': 'application/json' };
const COMMON_PORTS = [3000, 3001, 4173, 4200, 5000, 5173, 5174, 8000, 8080, 8888, 9000];
const HOST_RE = /^([sp][a-z0-9-]{8,60})\.preview\.localhost(?::(\d+))?$/;

function createPreview({ getRoot, getPort }) {
  const previews = new Map();   // label -> { kind, dir | port }

  const labelOf = req => { const m = HOST_RE.exec(String(req.headers.host || '')); return m && Number(m[2]) === getPort() ? m[1] : null; };
  const isHost = req => /\.preview\.localhost(:\d+)?$/.test(String(req.headers.host || ''));
  const origin = label => `http://${label}.preview.localhost:${getPort()}`;

  function findEntry(dir) {
    for (const n of ['index.html', 'index.htm', 'public/index.html', 'dist/index.html', 'build/index.html']) { try { if (fs.statSync(path.join(dir, n)).isFile()) return n; } catch {} }
    try { const f = fs.readdirSync(dir).find(n => /\.html?$/i.test(n) && !n.startsWith('.')); if (f) return f; } catch {}
    return '';
  }
  function insideRoot(p) { try { const r = fs.realpathSync(getRoot()), q = fs.realpathSync(p), rel = path.relative(r, q); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); } catch { return false; } }

  function open({ kind, path: rel, port }) {
    if (kind === 'port') {
      port = Number(port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) { const e = new Error('Enter a port between 1 and 65535.'); e.code = 400; throw e; }
      if (port === getPort()) { const e = new Error('That is LiteCode itself.'); e.code = 400; throw e; }
      const label = 'p' + port + '-' + crypto.randomBytes(6).toString('hex');
      previews.set(label, { kind: 'port', port });
      return { url: origin(label) + '/', label, kind, port };
    }
    const dirAbs = path.resolve(getRoot(), String(rel || '.'));
    let st; try { st = fs.statSync(dirAbs); } catch { const e = new Error('That folder or file does not exist.'); e.code = 400; throw e; }
    if (!insideRoot(dirAbs)) { const e = new Error('Preview only works inside the working folder.'); e.code = 400; throw e; }
    const dir = st.isDirectory() ? dirAbs : path.dirname(dirAbs);
    const entry = st.isDirectory() ? findEntry(dir) : path.basename(dirAbs);
    if (!entry) { const e = new Error('No .html file found in that folder.'); e.code = 400; throw e; }
    const label = 's' + crypto.randomBytes(8).toString('hex');
    previews.set(label, { kind: 'static', dir });
    return { url: origin(label) + '/' + entry.split(path.sep).map(encodeURIComponent).join('/'), label, kind: 'static', dir: path.relative(getRoot(), dir) || '.', entry };
  }

  function serveStatic(p, req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end(); }
    let pathname; try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
    if (pathname.includes('\0')) { res.writeHead(400); return res.end(); }
    const parts = pathname.split('/').filter(Boolean);
    if (parts.some(s => s === '..' || s.startsWith('.'))) { res.writeHead(404); return res.end('Not found'); }
    let file = path.join(p.dir, ...parts);
    try { if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html'); } catch {}
    let real; try { real = fs.realpathSync(file); } catch { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    const rel = path.relative(fs.realpathSync(p.dir), real);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !insideRoot(real)) { res.writeHead(404); return res.end('Not found'); }
    let st; try { st = fs.statSync(real); if (!st.isFile()) throw 0; } catch { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(real).toLowerCase()] || 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(real).on('error', () => res.destroy()).pipe(res);
  }

  function proxyHeaders(req, port) { const h = { ...req.headers, host: `localhost:${port}` }; delete h.cookie; if (h.origin) h.origin = `http://localhost:${port}`; if (h.referer) delete h.referer; return h; }
  function serveProxy(p, req, res) {
    const up = http.request({ host: '127.0.0.1', port: p.port, method: req.method, path: req.url, headers: proxyHeaders(req, p.port) }, r => {
      const h = { ...r.headers }; delete h['x-frame-options']; delete h['content-security-policy-report-only'];
      if (h['content-security-policy']) h['content-security-policy'] = String(h['content-security-policy']).replace(/frame-ancestors[^;]*;?/gi, '');
      delete h['set-cookie'];
      h['cache-control'] = 'no-store';
      res.writeHead(r.statusCode, h); r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<body style="font:15px system-ui;padding:32px;background:#111;color:#ddd"><h3>Nothing is running on port ${p.port}</h3><p>Start your dev server (for example <code>npm run dev</code>), then press reload.</p>`); } else res.destroy(); });
    req.pipe(up);
  }
  function upgrade(req, socket, head) {
    const label = labelOf(req), p = label && previews.get(label);
    if (!p || p.kind !== 'port') return socket.destroy();
    const up = net.connect(p.port, '127.0.0.1', () => {
      const h = proxyHeaders(req, p.port);
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(h)) raw += `${k}: ${Array.isArray(v) ? v.join(', ') : v}\r\n`;
      up.write(raw + '\r\n'); if (head && head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
  }
  function handle(req, res) {
    const label = labelOf(req), p = label && previews.get(label);
    if (!p) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('This preview is not open any more. Open it again from LiteCode.'); }
    return p.kind === 'static' ? serveStatic(p, req, res) : serveProxy(p, req, res);
  }
  function detect() {
    const own = getPort();
    return Promise.all(COMMON_PORTS.filter(p => p !== own).map(port => new Promise(resolve => {
      const s = net.connect({ host: '127.0.0.1', port, timeout: 250 }); const done = ok => { s.destroy(); resolve(ok ? port : 0); };
      s.once('connect', () => done(true)); s.once('timeout', () => done(false)); s.once('error', () => done(false));
    }))).then(r => r.filter(Boolean));
  }
  return { open, handle, upgrade, isHost, detect, findEntry, previews };
}
module.exports = { createPreview, COMMON_PORTS };
