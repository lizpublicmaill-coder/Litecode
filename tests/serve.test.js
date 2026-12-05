'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

function mockProvider() {
  return new Promise(r => {
    const s = http.createServer((req, res) => {
      let b = ''; req.on('data', d => b += d); req.on('end', async () => {
        if (/THINKSLOW/.test(b)) await new Promise(r => setTimeout(r, 9000));
        const j = JSON.parse(b), tools = j.tools && j.tools.length, nt = j.messages.filter(m => m.role === 'tool').length;
        const wants = j.messages.some(m => m.role === 'user' && /WRITE/.test(m.content));
        s.bodies.push(j);
        const isSub = j.messages.some(m => m.role === 'system' && /SUB-AGENT/.test(m.content)), wantsSub = j.messages.some(m => m.role === 'user' && /DELEGATE/.test(m.content));
        const big = j.messages.some(m => typeof m.content === 'string' && /BIGCTX/.test(m.content)), compacted = j.messages.some(m => typeof m.content === 'string' && /Summary of the work so far/.test(m.content)), isSum = j.messages.some(m => m.role === 'system' && /You compress a working session/.test(m.content));
        let msg = { role: 'assistant', content: 'plain reply' };
        if (isSum) msg = { role: 'assistant', content: 'SUMMARY TEXT' };
        else if (compacted) msg = { role: 'assistant', content: 'wrote it' };
        else if (isSub) msg = { role: 'assistant', content: 'sub report: found 3 files' };
        else if (tools && wantsSub) msg = nt === 0 ? { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'task', arguments: JSON.stringify({ description: 'Scan the repo', prompt: 'List files', kind: 'explore' }) } }] } : { role: 'assistant', content: 'delegated ok' };
        if (tools && wants && !compacted) msg = nt === 0 ? { role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write', arguments: JSON.stringify({ filePath: 'made.txt', content: 'hi' }) } }] } : { role: 'assistant', content: 'wrote it' };
        if (tools && j.messages.some(m => m.role === 'user' && /SLEEPY/.test(m.content))) msg = nt === 0 ? { role: 'assistant', content: null, tool_calls: [{ id: 'b1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'node -e "console.log(\'tick\'); setTimeout(() => {}, 30000)"' }) } }] } : { role: 'assistant', content: 'sleep done' };
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: 'stop' }], usage: { prompt_tokens: big && !isSum ? 900 : 10, completion_tokens: 5 } }));
      });
    });
    s.bodies = []; s.listen(0, '127.0.0.1', () => r(s));
  });
}

async function setup(extra = {}, prov = {}) {
  process.env.LITECODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-srv-home-'));
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-srv-ws-')));
  const m = await mockProvider();
  fs.writeFileSync(path.join(process.env.LITECODE_HOME, 'config.json'), JSON.stringify({ providers: [{ name: 'Mock', type: 'openai', baseUrl: `http://127.0.0.1:${m.address().port}/v1`, apiKey: 'sk-secret-key-123456', model: 'm', ...prov }], mode: 'agent', mcp: [], ...extra }));
  const { startServer } = require('../cli/serve');
  const h = await startServer({ root: ws, autoQuit: false });
  const base = `http://127.0.0.1:${h.port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { Cookie: 'lc=' + h.token, ...(method === 'POST' ? { 'content-type': 'application/json', 'x-lc': '1' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 40)); } };
  const done = () => { h.close(); m.close(); };
  return { h, ws, base, call, until, done, m };
}

test('server: needs the secret cookie, the right Host and the x-lc header', async () => {
  const { h, base, done } = await setup();
  try {
    assert.equal((await fetch(base + '/api/state')).status, 401);
    assert.equal((await fetch(base + '/')).status, 403);
    assert.equal((await fetch(base + '/?t=wrong', { redirect: 'manual' })).status, 403);
    const ok = await fetch(base + '/?t=' + h.token, { redirect: 'manual' });
    assert.equal(ok.status, 302); assert.match(ok.headers.get('set-cookie'), /lc=.*HttpOnly.*SameSite=Strict/);
    assert.equal((await fetch(base + '/api/send', { method: 'POST', headers: { Cookie: 'lc=' + h.token, 'content-type': 'application/json' }, body: '{"text":"x"}' })).status, 403);   // no x-lc header (cross-site form)
    const rebind = await new Promise(res => { const r = http.request({ host: '127.0.0.1', port: h.port, path: '/api/state', headers: { Host: 'evil.example:' + h.port, Cookie: 'lc=' + h.token } }, x => res(x.statusCode)); r.end(); });
    assert.equal(rebind, 403);
    assert.equal((await fetch(base + '/%2e%2e/package.json', { headers: { Cookie: 'lc=' + h.token } })).status, 404);
  } finally { done(); }
});

test('server: state never exposes API keys, and secrets in connectors are masked and kept', async () => {
  const { ws, call, done } = await setup();
  try {
    const s = await call('GET', '/api/state');
    assert.equal(s.status, 200); assert.ok(!JSON.stringify(s.json).includes('sk-secret-key-123456')); assert.equal(s.json.cfg.providers[0].hasKey, true);
    assert.equal((await call('POST', '/api/mcp/save', { server: { name: 'X', type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer topsecret' } } })).status, 200);
    const st = (await call('GET', '/api/state')).json; assert.ok(!JSON.stringify(st).includes('topsecret')); assert.equal(st.cfg.mcp[0].headers.Authorization, '••••••••');
    await call('POST', '/api/mcp/save', { index: 0, server: { ...st.cfg.mcp[0], enabled: false } });
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.LITECODE_HOME, 'config.json'), 'utf8'));
    assert.equal(saved.mcp[0].headers.Authorization, 'Bearer topsecret'); assert.equal(saved.mcp[0].enabled, false);
    assert.equal((await call('POST', '/api/mcp/save', { server: { name: 'bad', type: 'http', url: 'file:///etc/passwd' } })).status, 400);
    assert.equal((await call('POST', '/api/providers/save', { provider: { name: 'x', baseUrl: 'nope', model: 'm' } })).status, 400);
    assert.ok(ws);
  } finally { done(); }
});

test('server: chat mode answers, counts tokens and saves the chat', async () => {
  const { call, until, done } = await setup({ mode: 'chat' });
  try {
    assert.equal((await call('POST', '/api/send', { text: 'hello' })).status, 200);
    const s = await until(async () => { const j = (await call('GET', '/api/state')).json; return !j.running && j.items.some(i => i.kind === 'assistant') && j; });
    assert.equal(s.items.find(i => i.kind === 'assistant').text, 'plain reply'); assert.equal(s.tokens.in, 10); assert.equal(s.chats.length, 1);
    assert.equal((await call('POST', '/api/chats/new')).status, 200);
    const s2 = (await call('GET', '/api/state')).json; assert.equal(s2.items.length, 0);
    assert.equal((await call('POST', '/api/chats/open', { id: s.chats[0].id })).status, 200);
    assert.equal((await call('GET', '/api/state')).json.items.length, s.items.length);
  } finally { done(); }
});

test('server: agent edits wait for approval; deny changes nothing; allow writes; undo reverts', async () => {
  const { ws, call, until, done } = await setup();
  try {
    await call('POST', '/api/send', { text: 'WRITE it' });
    let s = await until(async () => { const j = (await call('GET', '/api/state')).json; return j.items.find(i => i.kind === 'confirm' && i.status === 'pending') && j; });
    const c = s.items.find(i => i.kind === 'confirm'); assert.match(c.req.summary, /made\.txt/); assert.equal(fs.existsSync(path.join(ws, 'made.txt')), false);
    await call('POST', '/api/respond', { id: c.id, allow: false });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    assert.equal(fs.existsSync(path.join(ws, 'made.txt')), false);
    await call('POST', '/api/send', { text: 'WRITE again' });
    s = await until(async () => { const j = (await call('GET', '/api/state')).json; return j.items.filter(i => i.kind === 'confirm' && i.status === 'pending')[0] && j; });
    await call('POST', '/api/respond', { id: s.items.filter(i => i.status === 'pending')[0].id, allow: true });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    assert.equal(fs.readFileSync(path.join(ws, 'made.txt'), 'utf8'), 'hi');
    assert.equal((await call('POST', '/api/undo')).status, 200); assert.equal(fs.existsSync(path.join(ws, 'made.txt')), false);
    assert.equal((await call('POST', '/api/undo')).status, 400);
  } finally { done(); }
});

test('server: Stop cancels a task that is waiting for approval', async () => {
  const { ws, call, until, done } = await setup();
  try {
    await call('POST', '/api/send', { text: 'WRITE it' });
    await until(async () => (await call('GET', '/api/state')).json.items.some(i => i.kind === 'confirm' && i.status === 'pending'));
    assert.equal((await call('POST', '/api/send', { text: 'again' })).status, 409);
    await call('POST', '/api/stop');
    await until(async () => !(await call('GET', '/api/state')).json.running);
    assert.equal(fs.existsSync(path.join(ws, 'made.txt')), false);
  } finally { done(); }
});

test('server: settings, folder browsing, export and folder switching are validated', async () => {
  const { ws, call, done } = await setup({ mode: 'chat' });
  try {
    await call('POST', '/api/cfg', { patch: { mode: 'plan', effort: 'nonsense', accent: 'green', appearance: 'light' } });
    const c = (await call('GET', '/api/state')).json.cfg; assert.equal(c.mode, 'plan'); assert.equal(c.accent, 'green'); assert.notEqual(c.effort, 'nonsense');
    const sub = path.join(ws, 'sub'); fs.mkdirSync(sub);
    assert.deepEqual((await call('POST', '/api/fs', { path: ws })).json.dirs.map(d => d.name), ['sub']);
    assert.equal((await call('POST', '/api/root', { path: path.join(ws, 'missing') })).status, 400);
    assert.equal((await call('POST', '/api/root', { path: sub })).status, 200);
    assert.equal((await call('GET', '/api/state')).json.root, sub);
    assert.equal((await call('POST', '/api/export', { name: '../x.md' })).status, 400);   // nothing to export yet
    await call('POST', '/api/send', { text: 'hi' });
    await new Promise(r => setTimeout(r, 600));
    assert.equal((await call('POST', '/api/export', { name: '../x.md' })).status, 400);
    assert.equal((await call('POST', '/api/export', { name: 'chat.md' })).status, 200); assert.ok(fs.existsSync(path.join(sub, 'chat.md')));
    fs.writeFileSync(path.join(sub, 'readme.txt'), 'x');
    assert.ok((await call('POST', '/api/files', { q: 'read' })).json.files.includes('readme.txt'));
  } finally { done(); }
});

test('server: file uploads are saved in the folder, size-checked, and included in the message', async () => {
  const { h, base, ws, call, until, done } = await setup({ mode: 'chat' });
  try {
    const up = (name, buf, headers = { 'x-lc': '1' }) => fetch(base + '/api/upload?name=' + encodeURIComponent(name), { method: 'POST', headers: { Cookie: 'lc=' + h.token, ...headers }, body: buf });
    assert.equal((await up('a.txt', 'x', {})).status, 403);                               // CSRF header required
    const r = await (await up('../../evil.txt', 'hello notes')).json();                   // path tricks are flattened
    assert.equal(r.path, '.litecode/uploads/evil.txt'); assert.equal(fs.readFileSync(path.join(ws, r.path), 'utf8'), 'hello notes');
    const z = await (await up('pack.zip', Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 9]))).json();
    assert.equal((await (await up('pack.zip', 'again')).json()).name, 'pack-2.zip');       // no overwrite
    assert.equal((await call('POST', '/api/send', { text: 'look', files: [r, z, { name: 'x', path: '../secret', size: 1 }] })).status, 200);
    await until(async () => !(await call('GET', '/api/state')).json.running);
    const s = (await call('GET', '/api/state')).json, u = s.items.find(i => i.kind === 'user');
    assert.equal(u.text, 'look'); assert.equal(u.files.length, 2);   // the '../secret' path was rejected
    assert.equal((await call('POST', '/api/send', { text: '', files: [] })).status, 400);
  } finally { done(); }
});

test('server: a sub-agent runs with its own context and reports back', async () => {
  const { call, until, m, done } = await setup();
  try {
    await call('POST', '/api/send', { text: 'DELEGATE the scan' });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    const s = (await call('GET', '/api/state')).json, sub = s.items.find(i => i.kind === 'subagent');
    assert.ok(sub, 'sub-agent card exists'); assert.equal(sub.status, 'ok'); assert.equal(sub.agent, 'explore'); assert.match(sub.result, /found 3 files/);
    assert.equal(s.items.filter(i => i.kind === 'assistant').pop().text, 'delegated ok');
    const subReq = m.bodies.find(j => j.messages.some(x => x.role === 'system' && /SUB-AGENT/.test(x.content)));
    assert.ok(!subReq.messages.some(x => /DELEGATE/.test(String(x.content))), 'sub-agent did not see the main conversation');
    assert.ok(!subReq.tools.some(t => ['task', 'ask_user', 'write', 'edit', 'bash'].includes(t.function.name)), 'explore sub-agent is read-only and cannot nest');
  } finally { done(); }
});

test('server: attached images are sent to the model as image content', async () => {
  const { h, base, call, until, m, done } = await setup({ mode: 'chat' });
  try {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
    const f = await (await fetch(base + '/api/upload?name=shot.png', { method: 'POST', headers: { Cookie: 'lc=' + h.token, 'x-lc': '1' }, body: png })).json();
    await call('POST', '/api/send', { text: 'what is this?', files: [f] });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    const parts = m.bodies[m.bodies.length - 1].messages.find(x => x.role === 'user').content;
    assert.ok(Array.isArray(parts) && parts.some(p => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')));
  } finally { done(); }
});

test('server: spend limit stops the chat; retry redoes the last prompt; search finds chats', async () => {
  const { call, until, m, done } = await setup({ mode: 'chat', limit: { cost: 0, tokens: 10 } });
  try {
    await call('POST', '/api/send', { text: 'first needle question' });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    assert.equal((await call('POST', '/api/send', { text: 'again' })).status, 400);     // 15 tokens used, over the limit of 10
    await call('POST', '/api/cfg', { patch: { limit: { cost: 0, tokens: 0 } } });
    const before = m.bodies.length;
    assert.equal((await call('POST', '/api/retry', { text: 'edited needle question' })).status, 200);
    await until(async () => !(await call('GET', '/api/state')).json.running);
    const s = (await call('GET', '/api/state')).json;
    assert.equal(s.items.filter(i => i.kind === 'user').length, 1); assert.equal(s.items.find(i => i.kind === 'user').text, 'edited needle question');
    assert.equal(m.bodies.length, before + 1);
    const r = (await call('POST', '/api/chats/search', { q: 'needle' })).json.results; assert.equal(r.length, 1); assert.match(r[0].snippet, /needle/);
    assert.equal((await call('POST', '/api/chats/search', { q: 'zzzz' })).json.results.length, 0);
  } finally { done(); }
});

test('server: changed-files list with diff, and per-file undo', async () => {
  const { ws, call, until, done } = await setup();
  try {
    await call('POST', '/api/send', { text: 'WRITE it' });
    const s = await until(async () => { const j = (await call('GET', '/api/state')).json; return j.items.filter(i => i.kind === 'confirm' && i.status === 'pending')[0] && j; });
    await call('POST', '/api/respond', { id: s.items.find(i => i.status === 'pending').id, allow: true });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    const ch = (await call('GET', '/api/changes')).json.files; assert.equal(ch.length, 1); assert.equal(ch[0].path, 'made.txt'); assert.equal(ch[0].created, true); assert.match(ch[0].diff, /\+ hi/);
    assert.equal((await call('POST', '/api/undo-file', { path: 'nope.txt' })).status, 400);
    assert.equal((await call('POST', '/api/undo-file', { path: 'made.txt' })).status, 200); assert.equal(fs.existsSync(path.join(ws, 'made.txt')), false);
    assert.equal((await call('GET', '/api/changes')).json.files.length, 0);
  } finally { done(); }
});

test('server: update check is off without a repo and tolerates a failing network', async () => {
  const { call, done } = await setup({ mode: 'chat' });
  try {
    const old = process.env.LITECODE_REPO; delete process.env.LITECODE_REPO;
    assert.equal((await call('GET', '/api/update')).json.enabled, false);
    process.env.LITECODE_REPO = 'nobody/nothing';
    const r = (await call('GET', '/api/update')).json; assert.equal(r.enabled, true); assert.equal(r.newer, false);
    await call('POST', '/api/cfg', { patch: { checkUpdates: false } }); assert.equal((await call('GET', '/api/update')).json.enabled, false);
    if (old === undefined) delete process.env.LITECODE_REPO; else process.env.LITECODE_REPO = old;
  } finally { done(); }
});

test('server: "always allow" is saved as a rule and skips later approvals; bad rules are refused', async () => {
  const { ws, call, until, done } = await setup();
  try {
    await call('POST', '/api/send', { text: 'WRITE it' });
    const s = await until(async () => { const j = (await call('GET', '/api/state')).json; return j.items.find(i => i.kind === 'confirm' && i.status === 'pending') && j; });
    const card = s.items.find(i => i.status === 'pending'); assert.match(card.req.remember, /Always allow edits to made\.txt/);
    await call('POST', '/api/respond', { id: card.id, allow: true, remember: true });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    assert.deepEqual((await call('GET', '/api/state')).json.cfg.rules, [{ tool: 'files', value: 'made.txt' }]);
    await call('POST', '/api/chats/new');
    await call('POST', '/api/send', { text: 'WRITE it again' });
    await until(async () => !(await call('GET', '/api/state')).json.running);                       // finished with no approval card
    const s2 = (await call('GET', '/api/state')).json; assert.equal(s2.items.filter(i => i.kind === 'confirm').length, 0); assert.equal(fs.readFileSync(path.join(ws, 'made.txt'), 'utf8'), 'hi');
    assert.equal((await call('POST', '/api/rules/add', { tool: 'bash', value: 'npm test; rm -rf /' })).status, 400);
    assert.equal((await call('POST', '/api/rules/add', { tool: 'bash', value: '*' })).status, 400);
    assert.equal((await call('POST', '/api/rules/add', { tool: 'nope', value: 'x' })).status, 400);
    assert.equal((await call('POST', '/api/rules/add', { tool: 'bash', value: 'npm test *' })).status, 200);
    assert.equal((await call('POST', '/api/rules/remove', { index: 0 })).status, 200);
    assert.deepEqual((await call('GET', '/api/state')).json.cfg.rules, [{ tool: 'bash', value: 'npm test *' }]);
    assert.equal((await call('POST', '/api/rules/clear')).status, 200); assert.deepEqual((await call('GET', '/api/state')).json.cfg.rules, []);
  } finally { done(); }
});

test('server: long chats are compacted automatically, before a send and in the middle of a task', async () => {
  const a = await setup({ mode: 'chat' }, { contextWindow: 1000 });
  try {
    await a.call('POST', '/api/send', { text: 'BIGCTX first question' });
    await a.until(async () => !(await a.call('GET', '/api/state')).json.running);
    await a.call('POST', '/api/send', { text: 'second question' });
    await a.until(async () => !(await a.call('GET', '/api/state')).json.running);
    const s = (await a.call('GET', '/api/state')).json; assert.ok(s.items.some(i => i.kind === 'divider' && /automatically/.test(i.text)));
    const last = a.m.bodies[a.m.bodies.length - 1]; const flat = JSON.stringify(last.messages);
    assert.ok(flat.includes('SUMMARY TEXT') && flat.includes('second question') && !flat.includes('BIGCTX first'));
  } finally { a.done(); }
  const b = await setup({}, { contextWindow: 1000 });
  try {
    await b.call('POST', '/api/send', { text: 'WRITE BIGCTX it' });
    const s0 = await b.until(async () => { const j = (await b.call('GET', '/api/state')).json; return j.items.find(i => i.kind === 'confirm' && i.status === 'pending') && j; });
    await b.call('POST', '/api/respond', { id: s0.items.find(i => i.status === 'pending').id, allow: true });
    await b.until(async () => !(await b.call('GET', '/api/state')).json.running);
    const s = (await b.call('GET', '/api/state')).json;
    assert.ok(s.items.some(i => i.kind === 'divider' && /automatically/.test(i.text)), 'compacted mid-task'); assert.equal(s.items.filter(i => i.kind === 'assistant').pop().text, 'wrote it');
    assert.equal(fs.readFileSync(path.join(b.ws, 'made.txt'), 'utf8'), 'hi');
  } finally { b.done(); }
});

test('server: a checkpoint is saved before the agent edits, and can be previewed and restored', async () => {
  const { spawnSync } = require('child_process');
  const { ws, call, until, done } = await setup();
  try {
    const g = (...a) => spawnSync('git', a, { cwd: ws, encoding: 'utf8' });
    g('init', '-q'); fs.writeFileSync(path.join(ws, 'made.txt'), 'before\n');
    assert.equal((await call('GET', '/api/checkpoints')).json.available, true);
    await call('POST', '/api/send', { text: 'WRITE it' });
    const s = await until(async () => { const j = (await call('GET', '/api/state')).json; return j.items.find(i => i.kind === 'confirm' && i.status === 'pending') && j; });
    assert.ok(s.items.some(i => i.kind === 'checkpoint'), 'checkpoint item shown');
    await call('POST', '/api/respond', { id: s.items.find(i => i.status === 'pending').id, allow: true });
    await until(async () => !(await call('GET', '/api/state')).json.running);
    assert.equal(fs.readFileSync(path.join(ws, 'made.txt'), 'utf8'), 'hi');
    const cps = (await call('GET', '/api/checkpoints')).json.list; assert.ok(cps.length >= 1); assert.match(cps[cps.length - 1].label, /Before: WRITE it/);
    const id = cps[cps.length - 1].id;
    assert.deepEqual((await call('POST', '/api/checkpoints/preview', { id })).json.changes, [{ status: 'M', path: 'made.txt' }]);
    assert.equal((await call('POST', '/api/checkpoints/restore', { id })).status, 200);
    assert.equal(fs.readFileSync(path.join(ws, 'made.txt'), 'utf8'), 'before\n');
    assert.equal((await call('POST', '/api/checkpoints/restore', { id: 'nope' })).status, 400);
  } finally { done(); }
});

test('server: rename, pin and fork chats; titles survive reopening', async () => {
  const { call, until, done } = await setup({ mode: 'chat' });
  try {
    await call('POST', '/api/send', { text: 'first chat question' }); await until(async () => !(await call('GET', '/api/state')).json.running);
    const first = (await call('GET', '/api/state')).json.chatId;
    assert.equal((await call('POST', '/api/chats/rename', { id: first, title: '  My   plan  ' })).status, 200);
    assert.equal((await call('GET', '/api/state')).json.chats.find(c => c.id === first).title, 'My plan');
    await call('POST', '/api/chats/new'); await call('POST', '/api/send', { text: 'second chat question' }); await until(async () => !(await call('GET', '/api/state')).json.running);
    const second = (await call('GET', '/api/state')).json.chatId;
    assert.equal((await call('GET', '/api/state')).json.chats[0].id, second, 'newest first');
    await call('POST', '/api/chats/pin', { id: first, pinned: true });
    const list = (await call('GET', '/api/state')).json.chats; assert.equal(list[0].id, first); assert.equal(list[0].pinned, true);
    const f = await call('POST', '/api/chats/fork', { id: first }); assert.equal(f.status, 200);
    const s = (await call('GET', '/api/state')).json; assert.notEqual(s.chatId, first); assert.equal(s.chats.find(c => c.id === s.chatId).title, 'Fork of My plan'); assert.ok(s.items.some(i => i.kind === 'user' && i.text === 'first chat question'));
    await call('POST', '/api/chats/open', { id: first });
    assert.equal((await call('GET', '/api/state')).json.chats.find(c => c.id === first).title, 'My plan');
    await call('POST', '/api/send', { text: 'follow up' }); await until(async () => !(await call('GET', '/api/state')).json.running);
    assert.equal((await call('GET', '/api/state')).json.chats.find(c => c.id === first).title, 'My plan', 'a custom title is not overwritten by new messages');
    await call('POST', '/api/chats/rename', { id: first, title: '' });
    assert.equal((await call('GET', '/api/state')).json.chats.find(c => c.id === first).title, 'first chat question');
    assert.equal((await call('POST', '/api/chats/rename', { id: 'zzzz', title: 'x' })).status, 404);
  } finally { done(); }
});

test('server: messages typed while the agent works are queued and run in order; Stop clears the queue', async () => {
  const { call, until, done } = await setup();
  try {
    await call('POST', '/api/send', { text: 'WRITE it' });
    const s = await until(async () => { const j = (await call('GET', '/api/state')).json; return j.items.find(i => i.kind === 'confirm' && i.status === 'pending') && j; });
    assert.equal((await call('POST', '/api/queue', { text: 'then say hi' })).json.queued, true);
    assert.deepEqual((await call('GET', '/api/state')).json.queue.map(q => q.text), ['then say hi']);
    await call('POST', '/api/respond', { id: s.items.find(i => i.status === 'pending').id, allow: true, always: true });
    const j = await until(async () => { const x = (await call('GET', '/api/state')).json; return !x.running && x.items.some(i => i.kind === 'user' && i.text === 'then say hi') && x; });
    assert.equal(j.queue.length, 0); assert.equal(j.items.filter(i => i.kind === 'assistant').pop().text, 'wrote it');
  } finally { done(); }
  const b = await setup();
  try {
    const call = b.call, until = b.until;
    await call('POST', '/api/send', { text: 'WRITE again please' });
    await until(async () => (await call('GET', '/api/state')).json.items.some(i => i.kind === 'confirm' && i.status === 'pending'));
    await call('POST', '/api/queue', { text: 'never runs' }); await call('POST', '/api/stop');
    await until(async () => !(await call('GET', '/api/state')).json.running); await new Promise(r => setTimeout(r, 200));
    const k = (await call('GET', '/api/state')).json; assert.equal(k.queue.length, 0); assert.ok(!k.items.some(i => i.text === 'never runs'));
  } finally { b.done(); }
});

test('server: shell output streams live and one command can be stopped without stopping the task', async () => {
  const { call, until, done } = await setup();
  try {
    await call('POST', '/api/send', { text: 'SLEEPY command please' });
    const s = await until(async () => { const j = (await call('GET', '/api/state')).json; return j.items.find(i => i.kind === 'confirm' && i.status === 'pending') && j; });
    await call('POST', '/api/respond', { id: s.items.find(i => i.status === 'pending').id, allow: true });
    const live = await until(async () => { const j = (await call('GET', '/api/state')).json; const g = j.items.find(i => i.kind === 'tools'); return g && g.calls[0].status === 'run' && /tick/.test(g.calls[0].out || '') && g; });
    assert.equal((await call('POST', '/api/kill', { callId: live.calls[0].id })).status, 200);
    await until(async () => !(await call('GET', '/api/state')).json.running);
    const j = (await call('GET', '/api/state')).json, g = j.items.find(i => i.kind === 'tools');
    assert.equal(g.calls[0].status, 'err'); assert.match(g.calls[0].error, /Stopped by the user/); assert.match(g.calls[0].out, /tick/);
    assert.equal(j.items.filter(i => i.kind === 'assistant').pop().text, 'sleep done', 'the task carried on after the command was stopped');
    assert.equal((await call('POST', '/api/kill', { callId: 'nope' })).status, 404);
  } finally { done(); }
});


test('long thinking: shows Keep waiting / Stop, keeps working, and finishes normally', async () => {
  const t = await setup({ stallMinutes: 0.05 });
  try {
    await t.call('POST', '/api/send', { text: 'THINKSLOW please' });
    const stall = await t.until(async () => { const st = (await t.call('GET', '/api/state')).json; return st.items.find(i => i.kind === "stall"); }, 8000);
    assert.ok(stall.minutes >= 1);
    assert.strictEqual((await t.call('POST', '/api/stall')).status, 200);
    assert.ok(!(await t.call('GET', '/api/state')).json.items.some(i => i.kind === 'stall'), 'prompt goes away after Keep waiting');
    await t.until(async () => { const st = (await t.call('GET', '/api/state')).json; return !st.running && st.items.some(i => i.kind === "assistant" && /plain reply/.test(i.text)); }, 12000);
    assert.ok(!(await t.call('GET', '/api/state')).json.items.some(i => i.kind === 'stall'));
    assert.strictEqual((await t.call('POST', '/api/stall')).status, 400);
  } finally { t.done(); }
});

test('long thinking: gives up only after the maximum wait', async () => {
  const t = await setup({ stallMinutes: 0.05, maxWaitMinutes: 0.1 });
  try {
    await t.call('POST', '/api/send', { text: 'THINKSLOW please' });
    await t.until(async () => { const st = (await t.call('GET', '/api/state')).json; return !st.running && st.items.some(i => i.kind === 'error' && /did not answer/.test(i.text)); }, 12000);
  } finally { t.done(); }
});

test('edit keeps the old answer as a version you can flip back to', async () => {
  const t = await setup();
  const idle = () => t.until(async () => { const st = (await t.call('GET', '/api/state')).json; return !st.running && st; }, 6000);
  try {
    await t.call('POST', '/api/send', { text: 'first prompt' }); await idle();
    await t.call('POST', '/api/send', { text: 'second prompt' }); let st = await idle();
    const users = () => st.items.filter(i => i.kind === 'user').map(i => i.text);
    assert.deepStrictEqual(users(), ['first prompt', 'second prompt']);
    const ui = st.items.findIndex(i => i.kind === 'user' && i.text === 'first prompt');
    // edit the FIRST prompt (not just the last one)
    assert.strictEqual((await t.call('POST', '/api/retry', { ui, text: 'first, edited' })).status, 200); st = await idle();
    assert.deepStrictEqual(users(), ['first, edited']);
    assert.deepStrictEqual(st.items[ui].ver, { n: 2, cur: 1 });
    assert.strictEqual(t.h.state.history.filter(m => m.role === "user").length, 1);
    // flip back: the original two-prompt conversation returns
    assert.strictEqual((await t.call('POST', '/api/version', { ui, to: 0 })).status, 200); st = (await t.call('GET', '/api/state')).json;
    assert.deepStrictEqual(users(), ['first prompt', 'second prompt']); assert.deepStrictEqual(st.items[ui].ver, { n: 2, cur: 0 });
    assert.strictEqual(t.h.state.history.filter(m => m.role === "user").length, 2);
    // and forward again
    await t.call('POST', '/api/version', { ui, to: 1 }); st = (await t.call('GET', '/api/state')).json; assert.deepStrictEqual(users(), ['first, edited']);
    assert.strictEqual((await t.call('POST', '/api/version', { ui, to: 5 })).status, 400);
    assert.strictEqual((await t.call('POST', '/api/retry', { ui: 99 })).status, 400);
    // a third version, then the conversation keeps working
    await t.call('POST', '/api/retry', { ui, text: 'third try' }); st = await idle(); assert.deepStrictEqual(st.items[ui].ver, { n: 3, cur: 2 });
    await t.call('POST', '/api/send', { text: 'follow up' }); st = await idle(); assert.deepStrictEqual(users(), ['third try', 'follow up']);
  } finally { t.done(); }
});
