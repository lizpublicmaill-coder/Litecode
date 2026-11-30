'use strict';
// End-to-end through the real main-process wiring: ipc.js -> loop -> OpenAI adapter -> HTTP -> dispatcher -> disk.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const registerAgentIpc = require('../agent/ipc');

function fakeElectron(userData, cfg) {
  const handlers = {}, listeners = {};
  const sent = [];
  const sender = { isDestroyed: () => false, send: (ch, m) => { sent.push(m); sender.onSend && sender.onSend(m); } };
  registerAgentIpc({
    ipcMain: { handle: (c, f) => { handlers[c] = f; }, on: (c, f) => { listeners[c] = f; } },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    app: { getPath: () => userData },
    readCfg: () => cfg,
    patchCfg: o => Object.assign(cfg, o),
  });
  return { handlers, listeners, sent, sender };
}

// A tiny OpenAI-compatible server that plays back a script of assistant turns.
function fakeModelServer(script) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', d => { b += d; });
    req.on('end', () => {
      requests.push(JSON.parse(b));
      const turn = script[requests.length - 1];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: turn }] }));
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}
const tc = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('agent:run end to end: confirmation round trip, tool execution, log file, final text', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'litecode-ipc-'));
  const root = path.join(base, 'ws'); fs.mkdirSync(root);
  const userData = path.join(base, 'ud'); fs.mkdirSync(userData);
  fs.writeFileSync(path.join(root, 'notes.txt'), 'hello\n');

  const m = await fakeModelServer([
    { role: 'assistant', content: 'Let me look.', tool_calls: [tc('a', 'list', {}), tc('b', 'read', { filePath: '../outside.txt' })] },
    { role: 'assistant', content: null, tool_calls: [tc('c', 'write', { filePath: 'out/new.txt', content: 'created by agent\n' })] },
    { role: 'assistant', content: 'Done: created out/new.txt.' },
  ]);
  try {
    const cfg = { agent: { root, mode: 'normal', autoApprove: false } };
    const el = fakeElectron(userData, cfg);
    const confirms = [];
    el.sender.onSend = msg => { if (msg.t === 'confirm') { confirms.push(msg); setImmediate(() => el.listeners['agent:confirm']({}, { reqId: msg.reqId, allow: true })); } };

    const ret = await el.handlers['agent:run']({ sender: el.sender }, { id: 'run1', p: { type: 'openai', baseUrl: m.url, model: 'fake', apiKey: 'k' }, task: 'make a file', history: [] });
    assert.deepEqual(ret, { ok: true });

    // The user was asked exactly once (the write), and the file exists only because they approved.
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].req.tool, 'write');
    assert.equal(fs.readFileSync(path.join(root, 'out/new.txt'), 'utf8'), 'created by agent\n');

    assert.ok(el.sent.length >= 8 && el.sent.every(x => x.id === 'run1'), 'every event must carry the run id');
    assert.deepEqual(el.sent.filter(x => x.t === 'call').map(x => x.callId), ['a', 'b', 'c']);
    const done = el.sent.find(x => x.t === 'done');
    assert.equal(done.text, 'Done: created out/new.txt.');
    assert.deepEqual(el.sent.filter(x => x.t === 'result').map(x => [x.name, x.ok]), [['list', true], ['read', false], ['write', true]]);

    // The model saw the traversal attempt fail, and never saw an absolute host path or the API key.
    const second = JSON.stringify(m.requests[1].messages);
    assert.ok(second.includes('is not allowed in paths'), 'model should be told ".." is rejected');
    assert.ok(!second.includes(base), 'host paths must not reach the model');
    assert.equal(m.requests[0].tools.length, 9);  // 8 file/shell tools + ask_user
    assert.ok(m.requests[0].messages[0].content.includes('untrusted DATA'));

    // Every call was logged.
    await new Promise(r => setTimeout(r, 50));
    const log = fs.readFileSync(path.join(userData, 'agent-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(log.map(l => [l.tool, l.ok]), [['list', true], ['read', false], ['write', true]]);
  } finally { m.server.close(); }
});

test('agent:run: read-only config exposes only 4 tools; denial and missing workspace are handled', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'litecode-ipc-'));
  const root = path.join(base, 'ws'); fs.mkdirSync(root);
  const m = await fakeModelServer([
    { role: 'assistant', content: null, tool_calls: [tc('w', 'write', { filePath: 'x.txt', content: 'no' })] },
    { role: 'assistant', content: 'Could not write; read-only.' },
  ]);
  try {
    const cfg = { agent: { root, mode: 'readonly' } };
    const el = fakeElectron(base, cfg);
    await el.handlers['agent:run']({ sender: el.sender }, { id: 'r2', p: { type: 'openai', baseUrl: m.url, model: 'f' }, task: 't' });
    assert.deepEqual(m.requests[0].tools.map(t => t.function.name), ['list', 'read', 'glob', 'grep', 'ask_user']);
    assert.equal(el.sent.find(x => x.t === 'result').ok, false);
    assert.equal(fs.existsSync(path.join(root, 'x.txt')), false);

    const none = fakeElectron(base, {});
    assert.match((await none.handlers['agent:run']({ sender: none.sender }, { id: 'r3', p: {}, task: 't' })).error, /workspace/i);
  } finally { m.server.close(); }
});

test('agent:stop aborts a pending confirmation and denies it', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'litecode-ipc-'));
  const root = path.join(base, 'ws'); fs.mkdirSync(root);
  const m = await fakeModelServer([{ role: 'assistant', content: null, tool_calls: [tc('w', 'write', { filePath: 'x.txt', content: 'x' })] }]);
  try {
    const el = fakeElectron(base, { agent: { root, mode: 'normal' } });
    el.sender.onSend = msg => { if (msg.t === 'confirm') setImmediate(() => el.listeners['agent:stop']({}, 'r4')); };
    await el.handlers['agent:run']({ sender: el.sender }, { id: 'r4', p: { type: 'openai', baseUrl: m.url, model: 'f' }, task: 't' });
    assert.equal(fs.existsSync(path.join(root, 'x.txt')), false);
    assert.ok(el.sent.some(x => x.t === 'done' && x.stopped));
  } finally { m.server.close(); }
});

test('ext IPC: connectors validate and persist, test connects, skills CRUD + toggle', async () => {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ud-')), cfg = {};
  const { handlers } = fakeElectron(ud, cfg);
  const ext = (op, arg) => handlers.ext({}, { op, arg });
  assert.match((await ext('mcp:save', { name: '', command: 'x' })).error, /name/i);
  assert.match((await ext('mcp:save', { name: 'w', type: 'http', url: 'ftp://x' })).error, /http/);
  const saved = await ext('mcp:save', { name: 'Fake', type: 'stdio', command: process.execPath, args: [path.join(__dirname, 'fixtures', 'mcp-server.js')], env: { A: 'b', bad: 5 } });
  assert.equal(saved.mcp.length, 1); assert.deepEqual(saved.mcp[0].env, { A: 'b' }); assert.equal(saved.mcp[0].ask, true);
  assert.deepEqual(cfg.ext.mcp[0].name, 'Fake');
  const t = await ext('mcp:test', saved.mcp[0]);
  assert.equal(t.ok, true); assert.deepEqual(t.tools, ['echo', 'boom']);
  assert.equal((await ext('mcp:test', { name: 'x', command: 'no-such-cmd-xyz' })).ok, false);
  assert.equal((await ext('mcp:delete', saved.mcp[0].id)).mcp.length, 0);
  let st = await ext('skill:save', { name: 'writer', description: 'Writes', body: 'Be brief' });
  assert.equal(st.skills[0].id, 'writer'); assert.equal(st.skills[0].enabled, true);
  assert.equal((await ext('skill:get', 'writer')).body, 'Be brief');
  assert.ok((await ext('skill:get', '../x')).error);
  st = await ext('skill:toggle', { id: 'writer', enabled: false }); assert.equal(st.skills[0].enabled, false);
  st = await ext('skill:delete', 'writer'); assert.equal(st.skills.length, 0);
});

test('ask_user: the choice card round-trips to the model; invalid options and no answer are errors', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'litecode-ipc-')), root = path.join(base, 'ws'); fs.mkdirSync(root);
  const m = await fakeModelServer([
    { role: 'assistant', content: null, tool_calls: [tc('q1', 'ask_user', { question: 'Which one?', options: ['super good code', 'great code', 'medium code'] }), tc('q2', 'ask_user', { question: 'x', options: ['only one'] })] },
    { role: 'assistant', content: 'You picked great code.' },
  ]);
  try {
    const el = fakeElectron(base, { agent: { root, mode: 'readonly' } });
    const cards = [];
    el.sender.onSend = msg => { if (msg.t === 'choose') { cards.push(msg); setImmediate(() => el.listeners['agent:choose']({}, { reqId: msg.reqId, choice: 'great code' })); } };
    await el.handlers['agent:run']({ sender: el.sender }, { id: 'c1', p: { type: 'openai', baseUrl: m.url, model: 'f' }, task: 't' });
    assert.equal(cards.length, 1); assert.deepEqual(cards[0].options, ['super good code', 'great code', 'medium code']);
    const toolMsgs = m.requests[1].messages.filter(x => x.role === 'tool').map(x => JSON.parse(x.content));
    assert.deepEqual(toolMsgs[0], { ok: true, choice: 'great code' });
    assert.equal(toolMsgs[1].ok, false); assert.match(toolMsgs[1].error, /2-6/);
  } finally { m.server.close(); }
});

test('agent:run: AGENTS.md in the workspace is added to the system prompt (capped)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'litecode-ipc-')), root = path.join(base, 'ws'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Run tests with `npm test`.\n' + 'x'.repeat(20000));
  const m = await fakeModelServer([{ role: 'assistant', content: 'ok' }]);
  try {
    const el = fakeElectron(base, { agent: { root, mode: 'normal' } });
    await el.handlers['agent:run']({ sender: el.sender }, { id: 'n1', p: { type: 'openai', baseUrl: m.url, model: 'f' }, task: 't' });
    const sys = m.requests[0].messages[0].content;
    assert.match(sys, /Run tests with `npm test`/);
    assert.ok(sys.length < 12000);
  } finally { m.server.close(); }
});
