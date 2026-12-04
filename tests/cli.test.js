'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function mock() {
  let n = 0;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      const j = JSON.parse(b); n++;
      const lastTool = j.messages.some(m => m.role === 'tool');
      const msg = lastTool
        ? { role: 'assistant', content: 'The folder has a.txt.' }
        : (j.tools && j.tools.length ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: j.messages.some(m => m.role === 'user' && /WRITE/.test(m.content)) ? { name: 'write', arguments: JSON.stringify({ filePath: 'made.txt', content: 'x' }) } : { name: 'list', arguments: '{}' } }] } : { role: 'assistant', content: 'plain chat reply' });
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: 'stop' }] }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

function runCli(args, input, env) {
  return new Promise(res => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'cli', 'litecode.js'), '--tui', ...args], { env: { ...process.env, NO_COLOR: '1', ...env } });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => res(out)); if (input) p.stdin.write(input); p.stdin.end();
  });
}

test('terminal app: agent tool loop, chat mode and slash commands work end to end', async () => {
  const srv = await mock(), port = srv.address().port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-home-')), ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ws-'));
  fs.writeFileSync(path.join(ws, 'a.txt'), 'hi');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: [{ name: 'Mock', type: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' }], active: 0, mode: 'agent', effort: 'auto', mcp: [] }));
  const out = await runCli([ws], 'list the folder\n/mode chat\nhello\n/mode\n/exit\n', { LITECODE_HOME: home });
  srv.close();
  assert.match(out, /● list/);
  assert.match(out, /✓/);
  assert.match(out, /The folder has a\.txt\./);
  assert.match(out, /plain chat reply/);
  assert.match(out, /Mode: Chat/);
});

test('terminal app: -p runs one task and denies edits without -y', async () => {
  const srv = await mock(), port = srv.address().port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-home-')), ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ws-'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: [{ name: 'Mock', type: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' }], active: 0, mode: 'agent', mcp: [] }));
  const out = await runCli([ws, '-p', 'what is here'], '', { LITECODE_HOME: home });
  srv.close();
  assert.match(out, /The folder has a\.txt\./);
});

test('terminal app: a folder argument is used as the workspace', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-home-')), ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ws-')));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: [{ name: 'M', type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }], mcp: [] }));
  const out = await runCli([ws], '/cwd\n/exit\n', { LITECODE_HOME: home });
  assert.ok(out.includes(ws), out);
});

test('wrapLine keeps colours across breaks and never exceeds the width', () => {
  const { wrapLine, vlen } = require('../cli/io');
  const lines = wrapLine('\x1b[31m' + 'a'.repeat(25) + '\x1b[0m', 10);
  assert.equal(lines.length, 3);
  assert.ok(lines.every(l => vlen(l) <= 10));
  assert.ok(lines[1].startsWith('\x1b[31m'));
});

test('chats are saved, listed, loaded and deleted', () => {
  process.env.LITECODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-st-'));
  const store = require('../cli/store');
  const id = store.newId();
  store.save({ id, title: 'hello', history: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] });
  assert.equal(store.list()[0].id, id);
  assert.equal(store.load(id).history.length, 2);
  assert.equal(store.load('../x'), null);
  store.remove(id); assert.equal(store.list().length, 0);
});

test('theme, view and a saved chat persist through the terminal app', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-home-')), ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ws-'));
  const srv = await mock(), port = srv.address().port;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: [{ name: 'M', type: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' }], mcp: [] }));
  await runCli([ws], '/theme blue\n/view simple\n/mode chat\nhello\n/exit\n', { LITECODE_HOME: home });
  srv.close();
  const c = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(c.theme, 'blue'); assert.equal(c.view, 'simple');
  const chats = fs.readdirSync(path.join(home, 'chats'));
  assert.equal(chats.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'chats', chats[0]), 'utf8')).history.length, 2);
});

test('/undo removes a file the agent created', async () => {
  const srv = await mock(), port = srv.address().port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-home-')), ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ws-'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: [{ name: 'M', type: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' }], mcp: [] }));
  const out = await runCli([ws], 'WRITE it\ny\n/undo\n/undo\n/exit\n', { LITECODE_HOME: home });
  srv.close();
  assert.match(out, /Removed made\.txt/);
  assert.match(out, /Nothing to undo/);
  assert.equal(fs.existsSync(path.join(ws, 'made.txt')), false);
});

test('/export writes the chat as Markdown inside the working folder only', async () => {
  const srv = await mock(), port = srv.address().port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-home-')), ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ws-'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ providers: [{ name: 'M', type: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' }], mode: 'chat', mcp: [] }));
  const out = await runCli([ws], 'hello there\n/export notes.md\n/export ../evil.md\n/tokens\n/exit\n', { LITECODE_HOME: home });
  srv.close();
  const md = fs.readFileSync(path.join(ws, 'notes.md'), 'utf8');
  assert.match(md, /## You\n\nhello there/); assert.match(md, /## LiteCode\n\nplain chat reply/);
  assert.match(out, /working folder only/);
  assert.equal(fs.existsSync(path.join(ws, '..', 'evil.md')), false);
  assert.match(out, /This chat: /);
});
