'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { connect } = require('../agent/mcp');

test('stdio MCP timeout reports the server stderr', async () => {
  const s = { type: 'stdio', command: process.execPath, args: ['-e', "console.error('boom: missing token');setInterval(()=>{},1000)"] };
  await assert.rejects(connect(s, { timeoutMs: 600 }), /timed out after 1s.*boom: missing token/);
});

test('tool call can be aborted', async () => {
  const srv = "process.stdin.on('data',d=>{for(const l of String(d).split('\\n')){if(!l)continue;const m=JSON.parse(l);if(m.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-03-26'}}));}})";
  const { callTool } = require('../agent/mcp');
  const c = await connect({ type: 'stdio', command: process.execPath, args: ['-e', srv] }, { timeoutMs: 5000 });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 150);
  await assert.rejects(callTool(c, 'x', {}, { signal: ac.signal }), /Aborted/);
  c.close();
});
