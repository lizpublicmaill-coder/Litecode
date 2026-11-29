// Tiny MCP server over stdio for tests: tools "echo" and "boom".
const rl = require('readline').createInterface({ input: process.stdin });
const send = o => process.stdout.write(JSON.stringify(o) + '\n');
rl.on('line', l => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [
    { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'boom', description: 'Fails', inputSchema: { type: 'object' } }] } });
  else if (m.method === 'tools/call') {
    if (m.params.name === 'boom') send({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'it broke' }] } });
    else send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo:' + m.params.arguments.text + ' key=' + (process.env.FAKE_KEY || '') + ' leak=' + (process.env.OPENAI_API_KEY || 'none') }] } });
  }
});
