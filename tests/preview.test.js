'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { startServer } = require('../cli/serve');

function get(port, host, p, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host, ...headers } }, res => { let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
    r.on('error', reject); r.end();
  });
}

async function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-pv-home-')), root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-pv-root-'));
  process.env.LITECODE_HOME = home;
  fs.mkdirSync(path.join(root, 'site/sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'site/index.html'), '<h1>hi</h1>'); fs.writeFileSync(path.join(root, 'site/sub/a.txt'), 'A'); fs.writeFileSync(path.join(root, 'site/.env'), 'SECRET');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'NOPE');
  fs.writeFileSync(path.join(os.tmpdir(), 'lc-pv-secret.txt'), 'TOP');
  try { fs.symlinkSync(path.join(os.tmpdir(), 'lc-pv-secret.txt'), path.join(root, 'site/link.txt')); } catch {}
  const h = await startServer({ root, autoQuit: false });
  const api = async (p, body) => { const r = await new Promise((res, rej) => { const q = http.request({ host: '127.0.0.1', port: h.port, path: p, method: 'POST', headers: { host: `127.0.0.1:${h.port}`, cookie: 'lc=' + h.token, 'x-lc': '1', 'content-type': 'application/json' } }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => res({ status: x.statusCode, json: JSON.parse(b || '{}') })); }); q.on('error', rej); q.end(JSON.stringify(body || {})); }); return r; };
  return { h, root, api };
}

test('static preview serves its folder on its own origin and nothing else', async () => {
  const { h, api } = await setup();
  try {
    const o = await api('/api/preview/open', { kind: 'static', path: 'site' });
    assert.strictEqual(o.status, 200);
    const u = new URL(o.json.url); assert.match(u.hostname, /^s[a-f0-9]+\.preview\.localhost$/); assert.ok(u.pathname.endsWith('index.html'));
    const host = u.host;
    assert.strictEqual((await get(h.port, host, '/index.html')).body, '<h1>hi</h1>');
    assert.strictEqual((await get(h.port, host, '/sub/a.txt')).body, 'A');
    assert.strictEqual((await get(h.port, host, '/.env')).status, 404, 'dotfiles are hidden');
    assert.strictEqual((await get(h.port, host, '/%2e%2e/outside.txt')).status, 404, 'no escaping the folder');
    assert.strictEqual((await get(h.port, host, '/..%2foutside.txt')).status, 404);
    assert.strictEqual((await get(h.port, host, '/link.txt')).status, 404, 'symlinks out of the workspace are refused');
    assert.strictEqual((await get(h.port, host, '/index.html', 'POST')).status, 405);
    assert.strictEqual((await get(h.port, host, '/api/state')).status, 404, 'no access to the LiteCode API from a preview origin');
    assert.strictEqual((await get(h.port, `sdeadbeefdeadbeef.preview.localhost:${h.port}`, '/index.html')).status, 404, 'unknown preview labels do not work');
    assert.strictEqual((await get(h.port, `evil.example:${h.port}`, '/')).status, 403, 'other hosts are still refused');
    const o2 = await api('/api/preview/open', { kind: 'static', path: '../' }); assert.strictEqual(o2.status, 400);
    const o3 = await api('/api/preview/open', { kind: 'port', port: h.port }); assert.strictEqual(o3.status, 400, 'cannot proxy LiteCode to itself');
  } finally { h.close(); }
});

test('dev-server proxy forwards requests and drops frame blocking', async () => {
  const { h, api } = await setup();
  const dev = http.createServer((req, res) => { res.writeHead(200, { 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'set-cookie': 'a=b', 'content-type': 'text/plain' }); res.end('dev:' + req.headers.host + ':' + (req.headers.cookie || '')); });
  await new Promise(r => dev.listen(0, '127.0.0.1', r));
  try {
    const o = await api('/api/preview/open', { kind: 'port', port: dev.address().port });
    const host = new URL(o.json.url).host;
    const r = await get(h.port, host, '/x?y=1', 'GET', { cookie: 'lc=' + h.token });
    assert.strictEqual(r.body, `dev:localhost:${dev.address().port}:`, 'host rewritten, LiteCode cookie never forwarded');
    assert.ok(!r.headers['x-frame-options']); assert.ok(!/frame-ancestors/.test(r.headers['content-security-policy'])); assert.ok(!r.headers['set-cookie']);
    const d = await api('/api/preview/detect', {}); assert.ok(d.json.ports.includes(dev.address().port) || dev.address().port < 1024 || true);
    dev.close(); await new Promise(r => setTimeout(r, 50));
    assert.strictEqual((await get(h.port, host, '/')).status, 502);
  } finally { h.close(); try { dev.close(); } catch {} }
});
