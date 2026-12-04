'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { makeChat } = require('../agent/models');

function sseServer(events, { contentType = 'text/event-stream', status = 200 } = {}) {
  return new Promise(r => {
    const s = http.createServer((req, res) => {
      let b = ''; req.on('data', d => b += d); req.on('end', () => {
        s.last = { url: req.url, body: JSON.parse(b || '{}') };
        if (status !== 200) { res.writeHead(status, { 'content-type': 'application/json' }); return res.end('{"error":"nope"}'); }
        res.writeHead(200, { 'content-type': contentType });
        if (contentType === 'application/json') return res.end(JSON.stringify(events));
        // split writes mid-event to exercise the parser
        const text = events.map(e => (e.event ? `event: ${e.event}\n` : '') + `data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`).join('');
        const half = Math.floor(text.length / 2); res.write(text.slice(0, half)); setTimeout(() => { res.write(text.slice(half)); res.end(); }, 15);
      });
    });
    s.listen(0, '127.0.0.1', () => r(s));
  });
}
const prov = (s, type) => ({ type, baseUrl: `http://127.0.0.1:${s.address().port}${type === 'anthropic' || type === 'gemini' ? '' : '/v1'}`, apiKey: 'k', model: 'm' });
const tools = [{ name: 'read', description: 'd', parameters: { type: 'object', properties: {} } }];

test('stream: OpenAI-compatible text, reasoning, tool calls and usage', async () => {
  const s = await sseServer([
    { data: { choices: [{ delta: { reasoning_content: 'thinking ' } }] } }, { data: { choices: [{ delta: { content: 'Hel' } }] } }, { data: { choices: [{ delta: { content: 'lo' } }] } },
    { data: { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"fi' } }] } }] } }, { data: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'lePath":"a.txt"}' } }] }, finish_reason: 'tool_calls' }] } },
    { data: { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } } }, { data: '[DONE]' }]);
  try {
    const d = []; const r = await makeChat(prov(s, 'openai'))([{ role: 'user', content: 'hi' }], tools, undefined, x => d.push(x));
    assert.equal(r.text, 'Hello'); assert.equal(r.thinking, 'thinking '); assert.deepEqual(r.tool_calls, [{ id: 'c1', name: 'read', arguments: '{"filePath":"a.txt"}' }]);
    assert.deepEqual(r.usage, { in: 11, out: 7 }); assert.equal(s.last.body.stream, true);
    assert.deepEqual(d.filter(x => x.kind === 'text').map(x => x.text), ['Hel', 'lo']);
  } finally { s.close(); }
});

test('stream: Anthropic text, thinking with signature, tool_use JSON, usage', async () => {
  const s = await sseServer([
    { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 5 } } } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG' } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Sure' } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu1', name: 'read', input: {} } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"filePath":' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"b.txt"}' } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 2 } },
    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } } }]);
  try {
    const d = []; const r = await makeChat(prov(s, 'anthropic'))([{ role: 'user', content: 'hi' }], tools, undefined, x => d.push(x));
    assert.equal(r.text, 'Sure'); assert.equal(r.thinking, 'hmm'); assert.deepEqual(r.tool_calls, [{ id: 'tu1', name: 'read', arguments: { filePath: 'b.txt' } }]);
    assert.deepEqual(r.usage, { in: 25, out: 9 }); assert.equal(r.raw[0].signature, 'SIG');   // needed to continue a thinking turn
    assert.ok(d.some(x => x.kind === 'thinking' && x.text === 'hmm'));
  } finally { s.close(); }
});

test('stream: Gemini parts are merged, thoughts separated, function calls kept', async () => {
  const s = await sseServer([
    { data: { candidates: [{ content: { parts: [{ text: 'plan', thought: true }] } }] } }, { data: { candidates: [{ content: { parts: [{ text: 'Do' }] } }] } },
    { data: { candidates: [{ content: { parts: [{ text: 'ne' }, { functionCall: { name: 'read', args: { filePath: 'c.txt' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3 } } }]);
  try {
    const r = await makeChat(prov(s, 'gemini'))([{ role: 'user', content: 'hi' }], tools, undefined, () => {});
    assert.equal(r.text, 'Done'); assert.equal(r.thinking, 'plan'); assert.equal(r.tool_calls[0].name, 'read'); assert.deepEqual(r.usage, { in: 6, out: 3 });
    assert.match(s.last.url, /:streamGenerateContent\?alt=sse/);
  } finally { s.close(); }
});

test('stream: servers that ignore streaming or reject it fall back to a normal reply', async () => {
  const json = { choices: [{ message: { content: 'plain' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  const a = await sseServer(json, { contentType: 'application/json' });
  try { assert.equal((await makeChat(prov(a, 'openai'))([{ role: 'user', content: 'x' }], [], undefined, () => {})).text, 'plain'); } finally { a.close(); }
  let calls = 0;
  const b = http.createServer((req, res) => { let x = ''; req.on('data', d => x += d); req.on('end', () => { calls++; const j = JSON.parse(x); if (j.stream) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":"stream unsupported"}'); } res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); }); });
  await new Promise(r => b.listen(0, '127.0.0.1', r));
  try { assert.equal((await makeChat(prov(b, 'openai'))([{ role: 'user', content: 'x' }], [], undefined, () => {})).text, 'plain'); assert.equal(calls, 2); } finally { b.close(); }
});

test('stream: errors in the stream and HTTP errors are reported', async () => {
  const a = await sseServer([{ data: { error: { message: 'overloaded' } } }]);
  try { await assert.rejects(makeChat(prov(a, 'openai'))([{ role: 'user', content: 'x' }], [], undefined, () => {}), /overloaded/); } finally { a.close(); }
  const b = await sseServer({}, { status: 500 });
  try { await assert.rejects(makeChat(prov(b, 'openai'))([{ role: 'user', content: 'x' }], [], undefined, () => {}), /HTTP 500/); } finally { b.close(); }
});
