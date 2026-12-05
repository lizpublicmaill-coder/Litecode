'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const custom = require('../cli/custom');
const checks = require('../agent/checks');
const { startServer } = require('../cli/serve');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('error checks catch broken JS/JSON/Python and stay quiet for good files', async () => {
  const root = tmp('lc-chk-');
  fs.writeFileSync(path.join(root, 'bad.js'), 'const a = ;\n'); fs.writeFileSync(path.join(root, 'ok.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(root, 'bad.json'), '{"a":'); fs.writeFileSync(path.join(root, 'bad.py'), 'def f(:\n  pass\n');
  const run = f => checks.afterEdit({ root, abs: path.join(root, f), rel: f });
  assert.match(await run('bad.js'), /Problems found in bad\.js[\s\S]*SyntaxError/);
  assert.strictEqual(await run('ok.js'), '');
  assert.match(await run('bad.json'), /Invalid JSON/);
  const py = await run('bad.py'); assert.ok(py === '' || /SyntaxError|invalid syntax/i.test(py));   // '' when python is not installed
  assert.strictEqual(await checks.afterEdit({ root, abs: path.join(root, 'bad.js'), rel: 'bad.js', checks: false, format: false }), '');
});

test('custom commands and agents load from markdown, project over global', () => {
  const home = tmp('lc-ch-'), root = tmp('lc-cr-'); process.env.LITECODE_HOME = home;
  fs.mkdirSync(path.join(home, 'commands'), { recursive: true }); fs.mkdirSync(path.join(root, '.litecode/commands'), { recursive: true }); fs.mkdirSync(path.join(root, '.litecode/agents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'commands/review.md'), 'global review'); fs.writeFileSync(path.join(root, '.litecode/commands/review.md'), '---\ndescription: Review a file\n---\nReview $ARGUMENTS carefully.');
  fs.writeFileSync(path.join(root, '.litecode/commands/../commands/bad name.md'), 'x'); fs.writeFileSync(path.join(root, '.litecode/agents/reviewer.md'), '---\ndescription: Reviews code\nmode: readonly\n---\nBe strict.');
  const cmds = custom.loadCommands(root); assert.strictEqual(cmds.length, 1);
  assert.strictEqual(cmds[0].description, 'Review a file'); assert.strictEqual(custom.expand(cmds[0], 'src/a.js'), 'Review src/a.js carefully.');
  assert.deepStrictEqual(custom.loadAgents(root).map(a => [a.name, a.mode]), [['reviewer', 'readonly']]);
});

test('redo, share-as-HTML, bearer token and hooks-free project folders', async () => {
  const home = tmp('lc-eh-'), root = tmp('lc-er-'); process.env.LITECODE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: [], active: 0 }));
  const h = await startServer({ root, autoQuit: false });
  const call = (p, body, hdr) => new Promise((res, rej) => { const q = http.request({ host: '127.0.0.1', port: h.port, path: p, method: 'POST', headers: { host: `127.0.0.1:${h.port}`, authorization: 'Bearer ' + h.token, 'x-lc': '1', 'content-type': 'application/json', ...hdr } }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => res({ status: x.statusCode, json: JSON.parse(b || '{}') })); }); q.on('error', rej); q.end(JSON.stringify(body || {})); });
  try {
    assert.strictEqual((await call('/api/redo')).status, 400);
    assert.strictEqual((await call('/api/export-html')).status, 400);
    h.state.items.push({ id: 'i1', kind: 'user', text: '<script>alert(1)</script> key sk-ant-abcdefghijklmnopqrstuvwx' }, { id: 'i2', kind: 'assistant', text: 'done' }); h.state.history.push({ role: 'user', content: 'hi' });
    const r = await call('/api/export-html'); assert.strictEqual(r.status, 200);
    const html = fs.readFileSync(path.join(root, r.json.path), 'utf8'); assert.ok(!html.includes('<script>alert')); assert.ok(html.includes('&lt;script&gt;')); assert.ok(!html.includes('sk-ant-abcdefghij'));
    assert.strictEqual((await call('/api/new-window')).status, 400, 'no extra windows outside the desktop app');
    // undo then redo restores the agent's edit
    const f = path.join(root, 'a.txt'); fs.writeFileSync(f, 'v2'); h.state.undo.push({ path: 'a.txt', abs: f, before: Buffer.from('v1') });
    assert.strictEqual((await call('/api/undo')).status, 200); assert.strictEqual(fs.readFileSync(f, 'utf8'), 'v1');
    assert.strictEqual((await call('/api/redo')).status, 200); assert.strictEqual(fs.readFileSync(f, 'utf8'), 'v2');
    assert.strictEqual((await call('/api/undo')).status, 200); assert.strictEqual(fs.readFileSync(f, 'utf8'), 'v1', 'redo puts the change back on the undo stack');
  } finally { h.close(); }
});

test('the agent is told about errors in the file it just wrote', async () => {
  const { createDispatcher } = require('../agent/tools');
  const root = tmp('lc-ae-'); const d = createDispatcher({ root, mode: 'normal', autoApprove: true, desktop: 'off', afterEdit: ({ abs, rel }) => checks.afterEdit({ root, abs, rel }) });
  const bad = await d.dispatch({ id: 'a', name: 'write', arguments: { filePath: 'x.js', content: 'function (' } });
  const good = await d.dispatch({ id: 'b', name: 'write', arguments: { filePath: 'y.js', content: 'const a = 1;\n' } });
  const txt = JSON.stringify(bad); assert.match(txt, /Problems found in x\.js/); assert.ok(!JSON.stringify(good).includes('Problems'));
});

test('read-only data (skills, plugins) can be fetched with POST as the app does', async () => {
  const home = tmp('lc-sk-'), root = tmp('lc-sr-'); process.env.LITECODE_HOME = home;
  const h = await startServer({ root, autoQuit: false });
  const call = p => new Promise((res, rej) => { const q = http.request({ host: '127.0.0.1', port: h.port, path: p, method: 'POST', headers: { host: `127.0.0.1:${h.port}`, authorization: 'Bearer ' + h.token, 'x-lc': '1', 'content-type': 'application/json' } }, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => res({ status: x.statusCode, json: JSON.parse(b || '{}') })); }); q.on('error', rej); q.end('{}'); });
  try { for (const p of ['/api/skills', '/api/plugins']) assert.strictEqual((await call(p)).status, 200, p); } finally { h.close(); }
});
