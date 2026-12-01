'use strict';
// Non-streaming tool-calling adapters. makeChat(provider) returns
//   async chat(messages, tools, signal) -> { text, tool_calls: [{id,name,arguments}], raw }
// Normalized messages (OpenAI-like):
//   {role:'system'|'user', content}
//   {role:'assistant', content, tool_calls?, raw?}     raw = provider-native blocks, replayed verbatim
//   {role:'tool', tool_call_id, name, content}         content = JSON string of the tool result
const { applyEffort } = require('./effort');

const argsObj = c => {
  if (c.arguments && typeof c.arguments === 'object') return c.arguments;
  try { const v = JSON.parse(c.arguments || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
};
/** The provider answered (HTTP 200) but gave back nothing at all: no text, no tool call, no thinking. Say why, as far as we can tell, instead of pretending nothing happened. */
function emptyError(provider, finishReason, refusal, toolCount) {
  const bits = [`${provider} returned an empty response (no text, no tool call).`];
  if (refusal) bits.push(`Refused: ${refusal}`);
  else if (finishReason && !/^(stop|end_turn|STOP)$/i.test(String(finishReason))) bits.push(`finish reason: ${finishReason}.`);
  if (toolCount) bits.push(`${toolCount} tools were offered to it — if this keeps happening, this model or endpoint may not support tool calling.`);
  return new Error(bits.join(' '));
}

const argsStr = c => (typeof c.arguments === 'string' ? c.arguments || '{}' : JSON.stringify(c.arguments || {}));

async function post(fetchImpl, url, headers, body, signal) {
  const r = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 500)}`);
  try { return JSON.parse(text); } catch { throw new Error('Provider returned invalid JSON'); }
}

function openaiChat(p, base, fetchImpl, effort) {
  return async (messages, tools, signal) => {
    const msgs = [];
    let imgs = [];   // tool messages cannot carry images in this API: attach them as one user message after the tool block
    const flush = () => { if (imgs.length) { msgs.push({ role: 'user', content: [{ type: 'text', text: 'Screenshot(s) returned by the tool above:' }, ...imgs.map(i => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))] }); imgs = []; } };
    for (const m of messages) {
      if (m.role !== 'tool') flush();
      if (m.role === 'assistant' && m.tool_calls?.length)
        msgs.push({ role: 'assistant', content: m.content || null, tool_calls: m.tool_calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: argsStr(c) } })) });
      else if (m.role === 'tool') { msgs.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content }); if (m.images) imgs.push(...m.images); }
      else msgs.push({ role: m.role, content: m.content });
    }
    flush();
    const body = { model: p.model, messages: msgs, max_tokens: p.maxTokens || 4096 };
    if (tools?.length) body.tools = tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    applyEffort(body, p, effort);
    const j = await post(fetchImpl, base + '/chat/completions', p.apiKey ? { Authorization: 'Bearer ' + p.apiKey } : {}, body, signal);
    const choice = j.choices?.[0], msg = choice?.message;
    if (!msg) throw new Error('Provider returned no message' + (j.error ? ': ' + (j.error.message || JSON.stringify(j.error)) : ''));
    const text = msg.content || '', tool_calls = (msg.tool_calls || []).map(tc => ({ id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments || '{}' }));
    const thinking = String(msg.reasoning_content || msg.reasoning || '');
    if (!text && !tool_calls.length && !thinking) throw emptyError('OpenAI-compatible', choice?.finish_reason, msg.refusal, body.tools?.length);
    const u = j.usage; return { text, thinking, tool_calls, ...(u ? { usage: { in: u.prompt_tokens || 0, out: u.completion_tokens || 0 } } : {}) };
  };
}

function anthropicChat(p, base, fetchImpl, effort) {
  return async (messages, tools, signal) => {
    const system = messages.find(m => m.role === 'system')?.content;
    const out = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'assistant') {
        out.push({ role: 'assistant', content: m.raw || [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...(m.tool_calls || []).map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: argsObj(c) })),
        ] });
      } else if (m.role === 'tool') {
        const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.images?.length
          ? [{ type: 'text', text: m.content }, ...m.images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } }))]
          : m.content };
        const last = out[out.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') last.content.push(block);
        else out.push({ role: 'user', content: [block] });
      } else out.push({ role: 'user', content: m.content });
    }
    const body = { model: p.model, max_tokens: p.maxTokens || 8192, messages: out, ...(system && { system }) };
    if (tools?.length) body.tools = tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    applyEffort(body, p, effort);
    const j = await post(fetchImpl, base + '/v1/messages', { 'x-api-key': p.apiKey, 'anthropic-version': '2023-06-01' }, body, signal);
    const blocks = j.content || [];
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
    const tool_calls = blocks.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, arguments: b.input || {} }));
    const thinking = blocks.filter(b => b.type === 'thinking' && b.thinking).map(b => b.thinking).join('\n\n');
    if (!text && !tool_calls.length && !thinking) throw emptyError('Anthropic', j.stop_reason, undefined, body.tools?.length);
    const u = j.usage; return { text, thinking, tool_calls, raw: blocks, ...(u ? { usage: { in: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), out: u.output_tokens || 0 } } : {}) };
  };
}

// Gemini accepts only a subset of JSON Schema; MCP servers send the full thing.
const GEM_DROP = new Set(['$schema', '$id', '$ref', '$defs', 'definitions', 'additionalProperties', 'default', 'examples', 'patternProperties', 'const', 'title', 'allOf', 'oneOf', 'not', 'if', 'then', 'else']);
function cleanSchema(s) {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== 'object') return s;
  const o = {};
  for (const [k, v] of Object.entries(s)) {
    if (GEM_DROP.has(k)) continue;
    if (k === 'type' && Array.isArray(v)) { o.type = v.find(x => x !== 'null') || 'string'; continue; }
    o[k] = k === 'properties' && v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([n, x]) => [n, cleanSchema(x)])) : cleanSchema(v);
  }
  return o;
}

function geminiChat(p, base, fetchImpl, effort) {
  let n = 0;
  return async (messages, tools, signal) => {
    const system = messages.find(m => m.role === 'system')?.content;
    const contents = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'assistant') {
        contents.push({ role: 'model', parts: m.raw || [
          ...(m.content ? [{ text: m.content }] : []),
          ...(m.tool_calls || []).map(c => ({ functionCall: { name: c.name, args: argsObj(c) } })),
        ] });
      } else if (m.role === 'tool') {
        let resp; try { resp = JSON.parse(m.content); } catch {}
        if (!resp || typeof resp !== 'object' || Array.isArray(resp)) resp = { result: m.content };
        const part = { functionResponse: { name: m.name, response: resp } };
        const last = contents[contents.length - 1];
        const target = last && last.role === 'user' && last.parts[0]?.functionResponse ? last : contents[contents.push({ role: 'user', parts: [] }) - 1];
        // function responses first, then any screenshots as inline image parts in the same turn
        const fi = target.parts.findLastIndex ? target.parts.findLastIndex(x => x.functionResponse) : target.parts.length - 1;
        target.parts.splice(fi + 1, 0, part);
        if (m.images) target.parts.push(...m.images.map(i => ({ inlineData: { mimeType: i.mime, data: i.data } })));
      } else contents.push({ role: 'user', parts: [{ text: m.content }] });
    }
    const body = { contents, ...(system && { systemInstruction: { parts: [{ text: system }] } }) };
    if (tools?.length) body.tools = [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, ...(Object.keys(t.parameters?.properties || {}).length ? { parameters: cleanSchema(t.parameters) } : {}) })) }];
    applyEffort(body, p, effort);
    const j = await post(fetchImpl, `${base}/v1beta/models/${encodeURIComponent(p.model)}:generateContent`, { 'x-goog-api-key': p.apiKey }, body, signal);
    const cand = j.candidates?.[0], parts = cand?.content?.parts;
    if (!parts) throw new Error('Gemini returned no content' + (j.promptFeedback?.blockReason ? ` (blocked: ${j.promptFeedback.blockReason})` : cand?.finishReason ? ` (finishReason: ${cand.finishReason})` : ''));
    const text = parts.filter(x => x.text && !x.thought).map(x => x.text).join('');
    const tool_calls = parts.filter(x => x.functionCall).map(x => ({ id: 'call_' + (++n), name: x.functionCall.name, arguments: x.functionCall.args || {} }));
    const thinking = parts.filter(x => x.text && x.thought).map(x => x.text).join('\n\n');
    if (!text && !tool_calls.length && !thinking) throw emptyError('Gemini', cand?.finishReason, undefined, body.tools?.length);
    const u = j.usageMetadata; return { text, thinking, tool_calls, raw: parts, ...(u ? { usage: { in: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) } } : {}) };
  };
}

function makeChat(p, { effort = 'auto', fetchImpl = fetch } = {}) {
  const base = String(p.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Provider has no Base URL');
  if (p.type === 'anthropic') return anthropicChat(p, base, fetchImpl, effort);
  if (p.type === 'gemini') return geminiChat(p, base, fetchImpl, effort);
  return openaiChat(p, base, fetchImpl, effort);
}

/** Ask the provider which models it offers. Returns a sorted list of ids. */
async function listModels(p, { fetchImpl = fetch, signal } = {}) {
  const base = String(p.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Provider has no Base URL');
  let url, headers = {};
  if (p.type === 'anthropic') { url = base + '/v1/models?limit=100'; headers = { 'x-api-key': p.apiKey || '', 'anthropic-version': '2023-06-01' }; }
  else if (p.type === 'gemini') { url = base + '/v1beta/models?pageSize=200'; headers = { 'x-goog-api-key': p.apiKey || '' }; }
  else { url = base + '/models'; if (p.apiKey) headers = { Authorization: 'Bearer ' + p.apiKey }; }
  const r = await fetchImpl(url, { headers, signal });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
  let j; try { j = JSON.parse(text); } catch { throw new Error('Provider returned invalid JSON'); }
  let ids;
  if (p.type === 'gemini') ids = (j.models || []).filter(x => !x.supportedGenerationMethods || x.supportedGenerationMethods.includes('generateContent')).map(x => String(x.name || '').replace(/^models\//, ''));
  else ids = (j.data || j.models || []).map(x => (typeof x === 'string' ? x : x.id || x.name));
  return [...new Set(ids.filter(Boolean))].sort();
}

module.exports = { makeChat, cleanSchema, emptyError, listModels };
