'use strict';
// Minimal MCP (Model Context Protocol) client: stdio and Streamable-HTTP transports, tools only.
const { spawn } = require('child_process');

const PROTOCOL = '2025-03-26';
const ENV_ALLOW = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'TERM', 'OS'];
const baseEnv = () => { const e = {}; for (const k of ENV_ALLOW) if (process.env[k] !== undefined) e[k] = process.env[k]; return e; };

// cmd.exe needs a shell for .cmd shims (npx, uvx...). Quote args and refuse the characters that cannot be quoted safely.
function winArg(a) {
  a = String(a);
  if (/[\r\n"%]/.test(a)) throw new Error(`Argument not allowed on Windows: ${JSON.stringify(a).slice(0, 60)}`);
  return /[\s&|<>^()!]/.test(a) || a === '' ? `"${a}"` : a;
}

class Rpc {
  constructor(timeoutMs) { this.id = 0; this.pending = new Map(); this.timeoutMs = timeoutMs; }
  hint() { return ''; }
  request(method, params, { timeoutMs, signal } = {}) {
    const id = ++this.id, ms = timeoutMs || this.timeoutMs;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP "${method}" timed out after ${Math.round(ms / 1000)}s${this.hint()}`)); }, ms);
      if (signal) signal.addEventListener('abort', () => { if (this.pending.delete(id)) { clearTimeout(t); reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); } }, { once: true });
      this.pending.set(id, { resolve, reject, t });
      this._send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }, ms).catch(e => { clearTimeout(t); this.pending.delete(id); reject(e); });
    });
  }
  notify(method, params) { return this._send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); }
  failAll(err) { for (const [id, p] of this.pending) { clearTimeout(p.t); p.reject(err); } this.pending.clear(); }
  _handle(msg) {
    if (Array.isArray(msg)) return msg.forEach(m => this._handle(m));
    if (!msg || typeof msg !== 'object') return;
    if (msg.method) {   // request/notification from the server: we only answer ping
      if (msg.id !== undefined) this._send({ jsonrpc: '2.0', id: msg.id, ...(msg.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Not supported' } }) }).catch(() => {});
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id); clearTimeout(p.t);
    if (msg.error) p.reject(new Error(String(msg.error.message || 'MCP error').slice(0, 500))); else p.resolve(msg.result);
  }
}

class StdioClient extends Rpc {
  constructor(server, { timeoutMs }) { super(timeoutMs); this.server = server; this.stderr = ''; }
  hint() { const t = this.stderr.trim().split('\n').pop(); return t ? ` (server said: ${t.slice(0, 200)})` : ' (the server printed nothing; is the command installed and does it speak MCP over stdio?)'; }
  async start() {
    const s = this.server, win = process.platform === 'win32';
    if (!s.command || !String(s.command).trim()) throw new Error('No command configured');
    const env = { ...baseEnv(), ...(s.env || {}) };
    const opts = { cwd: s.cwd || undefined, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !win };
    const args = (s.args || []).map(String);
    this.child = win
      ? spawn([String(s.command), ...args].map(winArg).join(' '), { ...opts, shell: true })
      : spawn(String(s.command), args, opts);
    let buf = '';
    this.child.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) { try { this._handle(JSON.parse(line)); } catch {} } }
    });
    this.child.stderr.on('data', d => { this.stderr = (this.stderr + d.toString()).slice(-2000); });
    this.child.stdin.on('error', () => {});
    this.child.on('error', e => this.failAll(new Error('Could not start: ' + e.message)));
    this.child.on('close', code => this.failAll(new Error(`Server exited (${code})${this.stderr.trim() ? ': ' + this.stderr.trim().split('\n').pop().slice(0, 200) : ''}`)));
  }
  _send(obj) { return new Promise((res, rej) => { if (!this.child || this.child.killed || !this.child.stdin.writable) return rej(new Error('Server is not running')); this.child.stdin.write(JSON.stringify(obj) + '\n', e => (e ? rej(e) : res())); }); }
  close() {
    const c = this.child; if (!c) return;
    try { c.stdin.end(); } catch {}
    try { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }); else process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch {} }
  }
}

class HttpClient extends Rpc {
  constructor(server, { timeoutMs, fetchImpl }) { super(timeoutMs); this.server = server; this.fetch = fetchImpl || fetch; this.sid = null; this.version = null; }
  async start() {
    let u; try { u = new URL(this.server.url); } catch { throw new Error('Invalid URL'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs are allowed');
  }
  async _send(obj, ms) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(this.server.headers || {}) };
    if (this.sid) headers['Mcp-Session-Id'] = this.sid;
    if (this.version) headers['MCP-Protocol-Version'] = this.version;
    let r;
    try { r = await this.fetch(this.server.url, { method: 'POST', headers, body: JSON.stringify(obj), signal: AbortSignal.timeout(ms || this.timeoutMs) }); }
    catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new Error('Timed out waiting for the server');
      const why = e && e.cause ? (e.cause.code || e.cause.message) : e && e.message;
      throw new Error('Could not reach ' + (() => { try { return new URL(this.server.url).host; } catch { return 'the server'; } })() + ' (' + String(why).slice(0, 120) + '). Check your internet connection, proxy or firewall.');
    }
    const sid = r.headers.get('mcp-session-id'); if (sid) this.sid = sid;
    if (r.status === 202) return;
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      const hint = r.status === 401 ? ' (the server rejected your token: check it is correct, not expired, and sent as "Authorization: Bearer <token>")'
        : r.status === 403 ? ' (access denied: the token lacks permission, or the server blocks this client)' : r.status === 404 ? ' (wrong URL?)' : '';
      throw new Error(`HTTP ${r.status}${hint}${text.trim() ? ': ' + text.trim().slice(0, 160) : ''}`);
    }
    if ((r.headers.get('content-type') || '').includes('text/event-stream') && r.body) {
      // Read the stream as it arrives and stop as soon as our answer is in (servers may keep the stream open).
      const reader = r.body.getReader(), dec = new TextDecoder(); let buf = '';
      const feed = ev => { const data = ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n'); if (data) { try { this._handle(JSON.parse(data)); } catch {} } };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (value) buf += dec.decode(value, { stream: true });
          let m; while ((m = buf.match(/\r?\n\r?\n/))) { feed(buf.slice(0, m.index)); buf = buf.slice(m.index + m[0].length); }
          if (done) { if (buf.trim()) feed(buf); break; }
          if (obj.id !== undefined && !this.pending.has(obj.id)) break;
        }
      } finally { try { await reader.cancel(); } catch {} }
    } else {
      const text = await r.text();
      if (text.trim()) { try { this._handle(JSON.parse(text)); } catch { throw new Error('Server returned something that is not MCP/JSON: ' + text.trim().slice(0, 100)); } }
    }
  }
  close() { /* stateless from our side */ }
}

async function connect(server, { timeoutMs = 60000, fetchImpl } = {}) {
  const c = server.type === 'http' ? new HttpClient(server, { timeoutMs, fetchImpl }) : new StdioClient(server, { timeoutMs });
  try {
    await c.start();
    const init = await c.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'LiteCode', version: '1.0.0' } });
    if (c instanceof HttpClient) c.version = init && init.protocolVersion || PROTOCOL;
    await c.notify('notifications/initialized');
    return c;
  } catch (e) { c.close(); throw e; }
}

async function listTools(c) {
  const tools = []; let cursor;
  for (let i = 0; i < 5; i++) {
    const r = await c.request('tools/list', cursor ? { cursor } : undefined);
    tools.push(...(r.tools || []));
    if (!(cursor = r.nextCursor)) break;
  }
  return tools;
}

const MAX_TEXT = 30000;
const CALL_TIMEOUT = 120000;
async function callTool(c, name, args, { signal, timeoutMs = CALL_TIMEOUT } = {}) {
  const r = await c.request('tools/call', { name, arguments: args || {} }, { signal, timeoutMs });
  let text = (r.content || []).map(p => p.type === 'text' ? p.text : p.type === 'image' ? '[image omitted]' : p.type === 'resource' ? (p.resource && p.resource.text) || '[resource omitted]' : `[${p.type} omitted]`).join('\n');
  if (!text && r.structuredContent) text = JSON.stringify(r.structuredContent);
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '…';
  return r.isError ? { ok: false, error: text || 'Tool reported an error' } : { ok: true, text };
}

const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'x';

/** Connect every server (in parallel; failures are reported, not fatal) and expose their tools as dispatcher extras. */
async function openServers(servers, opts = {}) {
  const used = new Set(), tools = [], errors = [], clients = [];
  await Promise.all(servers.map(async s => {
    try {
      const c = await connect(s, opts); clients.push(c);
      const list = await listTools(c);
      for (const t of list) {
        let name = `mcp_${slug(s.name)}_${slug(t.name)}`.slice(0, 64), n = 1;
        while (used.has(name)) name = `${name.slice(0, 60)}_${++n}`;
        used.add(name);
        const schema = t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : {};
        tools.push({
          name, server: s.name, tool: t.name,
          description: `[${s.name}] ${t.description || t.name}`.slice(0, 1000),
          parameters: { ...schema, type: 'object', properties: schema.properties || {} },
          auto: s.ask === false,
          summary: a => ({ summary: `Call ${s.name} › ${t.name}`, detail: JSON.stringify(a, null, 2).slice(0, 4000) }),
          run: (a, ctx) => callTool(c, t.name, a, { signal: ctx && ctx.signal }),
        });
      }
    } catch (e) { errors.push({ server: s.name, error: String(e.message || e).slice(0, 300) }); }
  }));
  return { tools, errors, close: () => clients.forEach(c => { try { c.close(); } catch {} }) };
}

module.exports = { connect, listTools, callTool, openServers, slug, winArg, PROTOCOL };
