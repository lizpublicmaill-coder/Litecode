'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { longFetch } = require('../agent/longfetch');

test('longFetch returns JSON, streams, and can be aborted', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/slow') return; // never answers
    if (req.url === '/sse') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: a\n\n'); return setTimeout(() => res.end('data: b\n\n'), 100); }
    let b = ''; req.on('data', c => b += c); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json', 'x-t': '1' }); res.end(JSON.stringify({ got: b, m: req.method })); });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const r = await longFetch(base + '/x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.headers.get('x-t'), '1'); assert.deepStrictEqual(await r.json(), { got: '{"a":1}', m: 'POST' });
    const s = await longFetch(base + '/sse'); const chunks = []; for await (const c of s.body) chunks.push(Buffer.from(c).toString()); assert.strictEqual(chunks.join(''), 'data: a\n\ndata: b\n\n');
    const ac = new AbortController(); const p = longFetch(base + '/slow', { signal: ac.signal }); setTimeout(() => ac.abort(), 50);
    await assert.rejects(p, e => e.name === 'AbortError');
  } finally { srv.closeAllConnections && srv.closeAllConnections(); srv.close(); }
});
