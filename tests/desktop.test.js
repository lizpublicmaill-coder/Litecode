'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDispatcher, getToolDefs } = require('../agent/tools');
const { pruneImages, runAgent } = require('../agent/loop');
const { makeChat } = require('../agent/models');
const { SCRIPTS } = require('../agent/desktop');

const ws = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-desk-'));
const call = (d, name, args) => d.dispatch({ id: 't', name, arguments: args });
const PNG = Buffer.from('fakepng').toString('base64');
function fakeRun(scripts) {
  return async script => {
    scripts.push(script);
    if (script.includes('CopyFromScreen')) return { code: 0, stdout: JSON.stringify({ left: 100, top: 50, width: 640, height: 360, scale: 0.5, png: PNG }), stderr: '' };
    if (script.includes('Get-Process')) return { code: 0, stdout: JSON.stringify([{ id: 1, process: 'notepad', title: 'x' }]), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
}
const make = (o = {}) => { const scripts = [], asks = []; const d = createDispatcher({ root: ws(), desktop: 'ask', desktopPlatform: 'win32', desktopRun: fakeRun(scripts), confirm: async r => { asks.push(r); return o.allow !== false; }, ...o }); return { d, scripts, asks }; };

test('desktop tools exist only on Windows, only when enabled, never in read-only mode', () => {
  const names = o => getToolDefs(o).map(t => t.name);
  assert.ok(!names({}).includes('screenshot'));
  assert.ok(!names({ desktop: 'ask', platform: 'linux' }).includes('screenshot'));
  assert.ok(names({ desktop: 'ask', platform: 'win32' }).includes('screenshot'));
  assert.ok(!names({ desktop: 'auto', platform: 'win32', mode: 'readonly' }).includes('mouse'));
  const d = createDispatcher({ root: ws(), desktop: 'ask', desktopPlatform: 'linux' });
  return call(d, 'screenshot', {}).then(r => assert.equal(r.ok, false));
});

test('screen viewing is asked once per task; denial blocks it', async () => {
  const { d, asks } = make();
  assert.equal((await call(d, 'windows', {})).ok, true);
  assert.equal((await call(d, 'screenshot', {})).ok, true);
  assert.equal(asks.length, 1);
  const no = make({ allow: false });
  const r = await call(no.d, 'screenshot', {});
  assert.equal(r.ok, false); assert.equal(no.scripts.length, 0);
});

test('screenshot returns an image that is not logged; mouse coordinates are mapped back to the screen', async () => {
  const logs = [];
  const { d, scripts } = make({ log: e => logs.push(e) });
  const shot = await call(d, 'screenshot', {});
  assert.equal(shot.image.data, PNG);
  assert.ok(!JSON.stringify(logs).includes(PNG));
  await call(d, 'mouse', { action: 'click', x: 200, y: 100 });   // scale .5, origin (100,50) -> (500,250)
  assert.match(scripts[scripts.length - 1], /SetCursorPos\(500,250\)/);
});

test('every input action asks in ask mode; automatic mode never asks; denial runs nothing', async () => {
  const a = make();
  await call(a.d, 'type_text', { text: 'hi' }); await call(a.d, 'press_keys', { keys: '^c' }); await call(a.d, 'launch', { target: 'notepad' });
  assert.equal(a.asks.length, 3);
  const auto = make({ desktop: 'auto' });
  await call(auto.d, 'type_text', { text: 'hi' }); await call(auto.d, 'screenshot', {});
  assert.equal(auto.asks.length, 0);
  const denied = make({ allow: false });
  assert.equal((await call(denied.d, 'press_keys', { keys: '%{F4}' })).ok, false);
  assert.equal(denied.scripts.length, 0);
});

test('user text is embedded as base64, never raw, in PowerShell scripts', () => {
  const evil = `'; Remove-Item C:\\ -Recurse #`;
  for (const s of [SCRIPTS.type_text({ text: evil }), SCRIPTS.launch({ target: evil, args: evil }), SCRIPTS.clipboard({ action: 'set', text: evil }), SCRIPTS.press_keys({ keys: evil })])
    assert.ok(!s.includes('Remove-Item'), s);
});

test('input validation and action limit', async () => {
  const { d } = make({ desktop: 'auto' });
  assert.equal((await call(d, 'type_text', { text: 'x'.repeat(2001) })).ok, false);
  assert.equal((await call(d, 'mouse', { action: 'click', x: 'a', y: 1 })).ok, false);
  assert.equal((await call(d, 'mouse', { action: 'teleport', x: 1, y: 1 })).ok, false);
  let last; for (let i = 0; i < 305; i++) last = await call(d, 'press_keys', { keys: 'a' });
  assert.equal(last.ok, false); assert.match(last.error, /limit/);
});

test('loop attaches screenshots to tool messages and keeps only the newest two', async () => {
  const { d } = make({ desktop: 'auto' });
  let n = 0;
  const chat = async () => (n++ < 4 ? { text: '', tool_calls: [{ id: 'c' + n, name: 'screenshot', arguments: {} }] } : { text: 'done', tool_calls: [] });
  const out = await runAgent({ chat, system: 's', task: 't', dispatch: d.dispatch, tools: d.tools });
  const tools = out.messages.filter(m => m.role === 'tool');
  assert.equal(tools.length, 4);
  assert.equal(tools.filter(m => m.images).length, 2);
  assert.ok(!tools[0].content.includes(PNG));
  const m = [{ role: 'tool', images: [1], content: '{}' }]; pruneImages(m, 2); assert.ok(m[0].images);
});

test('provider adapters carry screenshots in each provider\'s format', async () => {
  const msgs = [{ role: 'system', content: 's' }, { role: 'user', content: 'go' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'screenshot', arguments: {} }] },
    { role: 'tool', tool_call_id: 'c1', name: 'screenshot', content: '{"ok":true}', images: [{ mime: 'image/png', data: PNG }] }];
  const grab = async (type, reply) => { let body; const fetchImpl = async (u, o) => { body = JSON.parse(o.body); return { ok: true, text: async () => JSON.stringify(reply) }; };
    await makeChat({ type, baseUrl: 'http://x', apiKey: 'k', model: 'm' }, { fetchImpl })(msgs, [], undefined); return body; };
  const oa = await grab('openai', { choices: [{ message: { content: 'ok' } }] });
  assert.equal(oa.messages[oa.messages.length - 2].role, 'tool');
  const lastU = oa.messages[oa.messages.length - 1];
  assert.equal(lastU.role, 'user'); assert.ok(lastU.content.some(c => c.type === 'image_url' && c.image_url.url.endsWith(PNG)));
  const an = await grab('anthropic', { content: [{ type: 'text', text: 'ok' }] });
  const tr = an.messages[an.messages.length - 1].content[0];
  assert.equal(tr.type, 'tool_result'); assert.ok(tr.content.some(c => c.type === 'image' && c.source.data === PNG));
  const ge = await grab('gemini', { candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
  const parts = ge.contents[ge.contents.length - 1].parts;
  assert.ok(parts[0].functionResponse); assert.equal(parts[1].inlineData.data, PNG);
});

test('adapters surface the model\'s reasoning and the loop emits it as a thinking event', async () => {
  const run = async (type, reply) => makeChat({ type, baseUrl: 'http://x', apiKey: 'k', model: 'm' }, { fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify(reply) }) })([{ role: 'user', content: 'x' }], [], undefined);
  assert.equal((await run('openai', { choices: [{ message: { content: 'a', reasoning_content: 'r1' } }] })).thinking, 'r1');
  assert.equal((await run('anthropic', { content: [{ type: 'thinking', thinking: 'r2', signature: 's' }, { type: 'text', text: 'a' }] })).thinking, 'r2');
  assert.equal((await run('gemini', { candidates: [{ content: { parts: [{ text: 'r3', thought: true }, { text: 'a' }] } }] })).thinking, 'r3');
  const events = [];
  await runAgent({ chat: async () => ({ text: 'ok', thinking: 'pondering', tool_calls: [] }), system: 's', task: 't', dispatch: async () => ({ ok: true }), tools: [], onEvent: e => { if (e.t !== 'model') events.push(e); } });
  assert.deepEqual(events[0], { t: 'thinking', text: 'pondering' });
});
