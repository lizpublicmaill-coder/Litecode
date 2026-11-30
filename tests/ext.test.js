'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openServers, winArg } = require('../agent/mcp');
const X = require('../agent/extensions');
const { createDispatcher } = require('../agent/tools');
const { buildSystemPrompt } = require('../agent/loop');
const { cleanSchema } = require('../agent/models');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const SERVER = path.join(__dirname, 'fixtures', 'mcp-server.js');
const stdio = (o = {}) => ({ name: 'Fake Srv', type: 'stdio', command: process.execPath, args: [SERVER], ...o });
const call = (d, name, args) => d.dispatch({ id: 'x', name, arguments: args });

test('MCP stdio: connects, lists tools, calls them, passes only configured env', async () => {
  process.env.OPENAI_API_KEY = 'sk-should-not-leak';
  const r = await openServers([stdio({ env: { FAKE_KEY: 'abc' } })], { timeoutMs: 8000 });
  try {
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.tools.map(t => t.name), ['mcp_fake_srv_echo', 'mcp_fake_srv_boom']);
    const out = await r.tools[0].run({ text: 'hi' });
    assert.equal(out.ok, true); assert.match(out.text, /echo:hi key=abc leak=none/);
    const bad = await r.tools[1].run({});
    assert.equal(bad.ok, false); assert.equal(bad.error, 'it broke');
  } finally { r.close(); delete process.env.OPENAI_API_KEY; }
});

test('MCP: a broken server is reported, not fatal; the good one still works', async () => {
  const r = await openServers([stdio({ name: 'good' }), stdio({ name: 'bad', command: 'definitely-not-a-command-xyz', args: [] })], { timeoutMs: 5000 });
  try { assert.equal(r.tools.length, 2); assert.equal(r.errors.length, 1); assert.equal(r.errors[0].server, 'bad'); } finally { r.close(); }
});

test('MCP over HTTP (JSON and SSE replies, session header)', async () => {
  let sawSid = null;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', d => { b += d; });
    req.on('end', () => {
      const m = JSON.parse(b);
      if (m.method === 'notifications/initialized') { sawSid = req.headers['mcp-session-id']; res.statusCode = 202; return res.end(); }
      if (m.method === 'initialize') { res.setHeader('Content-Type', 'application/json'); res.setHeader('Mcp-Session-Id', 'S1'); return res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26' } })); }
      const result = m.method === 'tools/list' ? { tools: [{ name: 't', description: 'd', inputSchema: { type: 'object', properties: {} } }] } : { content: [{ type: 'text', text: 'auth=' + req.headers.authorization }] };
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`);
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const r = await openServers([{ name: 'web', type: 'http', url: `http://127.0.0.1:${srv.address().port}/mcp`, headers: { Authorization: 'Bearer k' } }], { timeoutMs: 5000 });
  try {
    assert.deepEqual(r.errors, []); assert.equal(sawSid, 'S1');
    assert.equal((await r.tools[0].run({})).text, 'auth=Bearer k');
  } finally { r.close(); srv.close(); }
});

test('MCP tools always ask (even with auto-approve) unless the server is set to auto; denial runs nothing', async () => {
  const r = await openServers([stdio()], { timeoutMs: 8000 });
  try {
    const asks = []; let allow = false;
    const d = createDispatcher({ root: tmp('lc-w-'), autoApprove: true, extraTools: r.tools, confirm: async q => { asks.push(q); return allow; } });
    assert.ok(d.tools.some(t => t.name === 'mcp_fake_srv_echo'));
    const denied = await call(d, 'mcp_fake_srv_echo', { text: 'a' });
    assert.equal(denied.ok, false); assert.equal(asks.length, 1); assert.equal(asks[0].tool, 'mcp');
    allow = true;
    assert.equal((await call(d, 'mcp_fake_srv_echo', { text: 'a' })).ok, true);
    assert.equal((await call(d, 'mcp_fake_srv_echo', {})).ok, false);        // missing required arg
    const ro = createDispatcher({ root: tmp('lc-w-'), mode: 'readonly', extraTools: r.tools, confirm: async () => true });
    assert.ok(!ro.tools.some(t => t.name.startsWith('mcp_')));
    assert.equal((await call(ro, 'mcp_fake_srv_echo', { text: 'a' })).ok, false);
  } finally { r.close(); }
});

test('secrets in MCP output are redacted before the model sees them', async () => {
  const d = createDispatcher({ root: tmp('lc-w-'), extraTools: [{ name: 'mcp_x_t', description: '', parameters: { type: 'object', properties: {} }, auto: true, run: async () => ({ ok: true, text: 'key sk-abcdefghijklmnopqrstuvwxyz123456' }) }] });
  assert.match((await call(d, 'mcp_x_t', {})).text, /REDACTED/);
});

test('skills: parse, save, scan, traversal-safe loading through the skill tool', async () => {
  const skills = tmp('lc-sk-'), plug = tmp('lc-pl-');
  assert.deepEqual(X.parseSkill('---\nname: a\ndescription: "does a"\n---\nBody'), { name: 'a', description: 'does a', body: 'Body' });
  assert.throws(() => X.saveSkill(skills, { name: '../evil', description: 'x', body: '' }));
  assert.throws(() => X.saveSkill(skills, { name: 'ok', description: '', body: '' }));
  X.saveSkill(skills, { name: 'deploy', description: 'How to deploy', body: 'Step 1: run `make`' });
  fs.writeFileSync(path.join(skills, 'deploy', 'notes.txt'), 'extra');
  fs.writeFileSync(path.join(skills, '..', 'lc-secret.txt'), 'outside');
  const ext = await X.buildExtensions({ skillsDir: skills, pluginsDir: plug, state: {} });
  assert.deepEqual(ext.skills, [{ name: 'deploy', description: 'How to deploy' }]);
  const d = createDispatcher({ root: tmp('lc-w-'), mode: 'readonly', extraTools: ext.tools });
  const s = await call(d, 'skill', { name: 'deploy' });
  assert.equal(s.ok, true); assert.match(s.instructions, /make/); assert.deepEqual(s.files, ['notes.txt']);
  assert.equal((await call(d, 'skill', { name: 'deploy', file: 'notes.txt' })).content, 'extra');
  assert.equal((await call(d, 'skill', { name: 'deploy', file: '../../lc-secret.txt' })).ok, false);
  assert.equal((await call(d, 'skill', { name: 'nope' })).ok, false);
  const off = await X.buildExtensions({ skillsDir: skills, pluginsDir: plug, state: { skillsOff: ['deploy'] } });
  assert.equal(off.skills.length, 0);
  assert.match(buildSystemPrompt({ workspaceName: 'w', mode: 'normal', skills: ext.skills }), /deploy: How to deploy/);
});

test('plugins: install copies skills; MCP servers run only after you allow each one', async () => {
  const src = tmp('lc-src-'), pdir = tmp('lc-pd-'), sdir = tmp('lc-sd-');
  fs.mkdirSync(path.join(src, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(path.join(src, 'plugin.json'), JSON.stringify({ name: 'acme', version: '1.2.0', description: 'Acme tools' }));
  fs.writeFileSync(path.join(src, 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Review code\n---\nBe kind.');
  fs.writeFileSync(path.join(src, '.mcp.json'), JSON.stringify({ mcpServers: { helper: { command: process.execPath, args: ['${CLAUDE_PLUGIN_ROOT}/srv.js'] } } }));
  fs.copyFileSync(SERVER, path.join(src, 'srv.js'));
  try { fs.symlinkSync('/etc/passwd', path.join(src, 'link')); } catch {}
  assert.throws(() => X.installPlugin(pdir, tmp('lc-empty-')));
  assert.equal(X.installPlugin(pdir, src), 'acme');
  assert.ok(!fs.existsSync(path.join(pdir, 'acme', 'link')));
  const [p] = X.listPlugins(pdir);
  assert.equal(p.version, '1.2.0'); assert.equal(p.skills[0].id, 'acme:review');
  assert.ok(p.servers[0].args[0].startsWith(path.join(pdir, 'acme')));
  const off = await X.buildExtensions({ skillsDir: sdir, pluginsDir: pdir, state: { plugins: { acme: { enabled: true, servers: {} } } } });
  assert.deepEqual(off.skills.map(s => s.name), ['acme:review']);
  assert.ok(!off.tools.some(t => t.name.startsWith('mcp_')));           // not allowed yet
  const on = await X.buildExtensions({ skillsDir: sdir, pluginsDir: pdir, state: { plugins: { acme: { enabled: true, servers: { helper: true } } } }, timeoutMs: 8000 });
  try { assert.ok(on.tools.some(t => t.name === 'mcp_acme_helper_echo')); } finally { on.close(); }
  const dis = await X.buildExtensions({ skillsDir: sdir, pluginsDir: pdir, state: { plugins: { acme: { enabled: false } } } });
  assert.equal(dis.skills.length, 0);
});

test('helpers: Windows arg quoting and Gemini schema cleaning', () => {
  assert.equal(winArg('a b'), '"a b"'); assert.equal(winArg('ok'), 'ok');
  assert.throws(() => winArg('a"b')); assert.throws(() => winArg('%PATH%'));
  assert.deepEqual(cleanSchema({ $schema: 'x', type: 'object', additionalProperties: false, properties: { a: { type: ['string', 'null'], default: 1 } } }), { type: 'object', properties: { a: { type: 'string' } } });
});

test('MCP HTTP: an SSE stream that never closes still works; 401 gives a useful hint', async () => {
  const open = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', d => { b += d; });
    req.on('end', () => {
      if (req.url === '/denied') { res.statusCode = 401; return res.end('bad credentials'); }
      const m = JSON.parse(b);
      if (m.method === 'notifications/initialized') { res.statusCode = 202; return res.end(); }
      const result = m.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] };
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`);   // note: no res.end()
      open.push(res);
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ok = await openServers([{ name: 'h', type: 'http', url: base + '/mcp' }], { timeoutMs: 4000 });
    assert.deepEqual(ok.errors, []); assert.equal(ok.tools.length, 1);
    const bad = await openServers([{ name: 'h', type: 'http', url: base + '/denied' }], { timeoutMs: 4000 });
    assert.match(bad.errors[0].error, /HTTP 401.*token/);
    const down = await openServers([{ name: 'h', type: 'http', url: 'http://127.0.0.1:1/x' }], { timeoutMs: 2000 });
    assert.match(down.errors[0].error, /Could not reach/);
  } finally { open.forEach(r => r.end()); srv.close(); }
});
