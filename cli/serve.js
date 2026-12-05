'use strict';
// LiteCode app: a small local web server + the window UI in ../ui. The exe opens it in an app window (Edge/Chrome in
// "--app" mode), so it looks and feels like a desktop app without bundling Electron or Tauri.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const cfgMod = require('./config');
const store = require('./store');
const { createCheckpoints } = require('./checkpoints');
const X = require('../agent/extensions');
const { createDispatcher, lineDiff } = require('../agent/tools');
const { makeChat, listModels } = require('../agent/models');
const { runAgent, buildSystemPrompt } = require('../agent/loop');
const { ToolError } = require('../agent/workspace');
const { redact } = require('../agent/redact');
const checks = require('../agent/checks');
const custom = require('./custom');
const { openServers } = require('../agent/mcp');

const VERSION = require('../package.json').version;
const MASK = '••••••••';
const UI_DIR = path.join(__dirname, '..', 'ui');
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.css': ['app.css', 'text/css; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/icon.png': ['icon.png', 'image/png'] };
const err = (code, message) => Object.assign(new Error(message), { code });

function startServer({ root, token = crypto.randomBytes(24).toString('hex'), port = 0, autoQuit = true, onQuit = () => {}, remoteLabel = '', onRemote = null, onNewWindow = null } = {}) {
  const S = {
    root, cfg: cfgMod.load(), chatId: store.newId(), history: [], items: [], tokens: { in: 0, out: 0, cost: 0 },
    run: null, redo: [], slots: {}, lastIn: 0, queue: [], meta: { title: null, pinned: false }, qseq: 0, pending: new Map(), undo: [], clients: new Set(), autoApprove: false, seq: 0, firstRun: cfgMod.needsDataFolder(),
  };
  S.cfg.ext = { skillsOff: [], plugins: {}, ...(S.cfg.ext || {}) };
  S.cp = createCheckpoints(S.root);
  S.cfg.recent = Array.isArray(S.cfg.recent) ? S.cfg.recent : [];
  const save = () => cfgMod.save(S.cfg);
  // Hooks come from the global config only (never from a project folder), so opening a stranger's repo cannot run code.
  const hookList = name => { const h = (S.cfg.hooks || {})[name]; return (Array.isArray(h) ? h : h ? [h] : []).map(String).filter(Boolean).slice(0, 5); };
  const runHooks = (name, env) => { for (const cmd of hookList(name)) { try { const c = spawn(cmd, { shell: true, cwd: S.root, windowsHide: true, stdio: 'ignore', env: { ...process.env, LITECODE_ROOT: S.root, ...env } }); const t = setTimeout(() => { try { c.kill(); } catch {} }, 60000); c.on('exit', () => clearTimeout(t)); c.on('error', () => clearTimeout(t)); } catch {} } };
  const afterEditHook = async ({ abs, rel }) => {
    const note = await checks.afterEdit({ root: S.root, abs, rel, format: S.cfg.autoFormat !== false, checks: S.cfg.autoChecks !== false });
    runHooks('afterEdit', { LITECODE_FILE: abs, LITECODE_REL: rel }); return note;
  };
  const skillsDir = () => path.join(cfgMod.home(), 'skills');
  const pluginsDir = () => path.join(cfgMod.home(), 'plugins');

  /* ---------------------------- views & events ---------------------------- */
  const maskObj = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, v ? MASK : v]));
  const publicCfg = () => ({
    ...S.cfg,
    providers: S.cfg.providers.map(p => { const { apiKey, ...rest } = p; return { ...rest, hasKey: !!cfgMod.activeProvider({ providers: [p], active: 0 }).apiKey }; }),
    mcp: S.cfg.mcp.map(m => ({ ...m, headers: maskObj(m.headers), env: maskObj(m.env) })),
    autoApprove: S.autoApprove,
  });
  const chats = () => store.list();
  const snapshot = () => ({
    version: VERSION, commands: custom.loadCommands(S.root).map(c => ({ name: c.name, description: c.description, body: c.body })), remote: remoteLabel || '', platform: process.platform, home: cfgMod.home(), root: S.root, rootName: path.basename(S.root) || S.root,
    cfg: publicCfg(), firstRun: S.firstRun, chatId: S.chatId, items: S.items, tokens: S.tokens, chats: chats(), queue: queueView(), running: !!S.run,
    presets: Object.keys(cfgMod.PRESETS).map(k => ({ key: k, ...cfgMod.PRESETS[k] })), connectorPresets: Object.entries(cfgMod.CONNECTOR_PRESETS).map(([label, p]) => ({ label, name: p.name, type: p.type, hint: p.hint })),
  });
  const emit = ev => { const line = `data: ${JSON.stringify(ev)}\n\n`; for (const c of S.clients) { try { c.write(line); } catch {} } };
  const addItem = item => { item = { id: 'i' + (++S.seq), ...item }; if (item.kind === 'user' && S.slots[S.items.length]) item.ver = { n: S.slots[S.items.length].vs.length, cur: S.slots[S.items.length].cur }; S.items.push(item); emit({ t: 'item', item }); return item; };
  const removeItem = id => { const i = S.items.findIndex(x => x.id === id); if (i >= 0) { S.items.splice(i, 1); emit({ t: 'remove', id }); } };
  const patchItem = (id, patch) => { const it = S.items.find(i => i.id === id); if (!it) return; Object.assign(it, patch); emit({ t: 'patch', id, patch }); };
  const setTokens = () => emit({ t: 'tokens', tokens: S.tokens });
  const persist = () => { try { store.save({ id: S.chatId, title: S.meta.title || store.titleOf(S.history), customTitle: !!S.meta.title, pinned: !!S.meta.pinned, history: S.history, items: S.items, tokens: S.tokens, slots: S.slots }); } catch {} emit({ t: 'chats', chats: chats() }); };
  const sendCfg = () => emit({ t: 'cfg', cfg: publicCfg() });
  // Where in the model's history a given prompt (by position in the chat) starts. Only prompts after the last compaction can be redone.
  const historyIndex = ui => {
    if (!S.items[ui] || S.items[ui].kind !== 'user') throw err(400, 'Nothing to redo there.');
    if (S.items.slice(ui).some(i => i.kind === 'divider')) throw err(400, 'Cannot redo across a compaction.');
    let last = -1; for (let i = 0; i < ui; i++) if (S.items[i].kind === 'divider') last = i;
    const n = S.items.slice(last + 1, ui).filter(i => i.kind === 'user').length;
    let c = -1; for (let i = 0; i < S.history.length; i++) if (S.history[i].role === 'user' && !String(S.history[i].content).startsWith('Summary of the earlier conversation:')) { c++; if (c === n) return i; }
    throw err(400, 'Nothing to redo there.');
  };
  const captureTail = (ui, hi) => ({ items: S.items.slice(ui), history: S.history.slice(hi), deeper: Object.fromEntries(Object.entries(S.slots).filter(([k]) => Number(k) > ui)) });
  const resetChat = () => { S.chatId = store.newId(); S.history = []; S.items = []; S.tokens = { in: 0, out: 0, cost: 0 }; S.undo = []; S.redo = []; S.slots = {}; S.lastIn = 0; S.meta = { title: null, pinned: false }; S.queue = []; emit({ t: 'queue', queue: [] }); emit({ t: 'chat', chatId: S.chatId, items: S.items, tokens: S.tokens }); emit({ t: 'chats', chats: chats() }); };

  /* ------------------------------- the agent ------------------------------- */
  const readNotes = () => { try { const f = path.join(S.root, 'AGENTS.md'); if (fs.lstatSync(f).isSymbolicLink() || fs.statSync(f).size > 200000) return ''; return fs.readFileSync(f, 'utf8').slice(0, 8000).trim(); } catch { return ''; } };
  const logFile = () => path.join(cfgMod.home(), 'agent-log.jsonl');
  const log = e => { try { fs.mkdirSync(cfgMod.home(), { recursive: true }); fs.appendFile(logFile(), JSON.stringify(e) + '\n', () => {}); } catch {} };
  const callLabel = (name, a) => { if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } } a = a || {}; return String(a.filePath || a.path || a.pattern || a.command || a.url || a.name || a.query || '').replace(/\s+/g, ' ').slice(0, 140); };

  function ready() {
    const p = cfgMod.activeProvider(S.cfg);
    if (!p) throw err(400, 'Add a provider first (Settings → Providers).');
    if (!p.apiKey && !/localhost|127\.0\.0\.1/.test(p.baseUrl || '')) throw err(400, `No API key for ${p.name}. Add one in Settings → Providers.`);
    return p;
  }
  const addUsage = (provider, u) => {
    if (!u) return;
    S.tokens.in += u.in; S.tokens.out += u.out;
    if (provider.priceIn || provider.priceOut) S.tokens.cost += (u.in * (+provider.priceIn || 0) + u.out * (+provider.priceOut || 0)) / 1e6;
    setTokens();
    const hit = limitHit();
    if (hit && S.run && !S.run.limited) { S.run.limited = true; addItem({ kind: 'notice', text: `Stopped: this chat reached ${hit}. Raise it in Settings → General.` }); S.run.ac.abort(); }
  };

  /* saved approval rules: "always allow" for one specific thing, never for dangerous commands */
  const CHAIN = /[;&|<>`$()\n\r]/;
  function ruleFor(req) {
    if (!req || req.danger) return null;
    if (req.tool === 'bash') { const c = String(req.detail || '').trim(); if (!c || c.length > 300 || CHAIN.test(c)) return null; return { tool: 'bash', value: c, label: 'Always allow this command' }; }
    if (req.tool === 'edit' || req.tool === 'write') {
      const p = String(req.path || ''); if (!p || p.includes('..')) return null; const i = p.lastIndexOf('/');
      return i >= 0 ? { tool: 'files', value: p.slice(0, i + 1), label: `Always allow edits in ${p.slice(0, i + 1)}` } : { tool: 'files', value: p, label: `Always allow edits to ${p}` };
    }
    if (req.tool === 'webfetch') { try { const h = new URL(req.detail).hostname; return { tool: 'webfetch', value: h, label: `Always allow fetching ${h}` }; } catch { return null; } }
    if (req.tool === 'mcp' && req.name) return { tool: 'mcp', value: req.name, label: `Always allow ${req.name}` };
    return null;
  }
  function ruleMatches(rule, req) {
    if (!rule || req.danger) return false;
    if (rule.tool === 'bash') {
      if (req.tool !== 'bash') return false; const c = String(req.detail || '').trim(); if (!c || CHAIN.test(c)) return false;
      if (rule.value.endsWith('*')) { const pre = rule.value.slice(0, -1); return c.startsWith(pre) || c === pre.trim(); }
      return c === rule.value;
    }
    if (rule.tool === 'files') { if (req.tool !== 'edit' && req.tool !== 'write') return false; const p = String(req.path || ''); if (!p || p.includes('..')) return false; return rule.value.endsWith('/') ? p.startsWith(rule.value) : p === rule.value; }
    if (rule.tool === 'webfetch') { if (req.tool !== 'webfetch') return false; try { return new URL(req.detail).hostname === rule.value; } catch { return false; } }
    if (rule.tool === 'mcp') return req.tool === 'mcp' && req.name === rule.value;
    return false;
  }
  const addRule = r => { S.cfg.rules = Array.isArray(S.cfg.rules) ? S.cfg.rules : []; if (!S.cfg.rules.some(x => x.tool === r.tool && x.value === r.value)) { S.cfg.rules.push({ tool: r.tool, value: r.value }); save(); sendCfg(); } };
  /* live shell output and per-command stop */
  const procs = new Map(), outBuf = new Map(), outTimer = new Map();
  const findCall = id => { for (const it of S.items) if ((it.kind === 'tools' || it.kind === 'subagent') && it.calls) { const c = it.calls.find(x => x.id === id); if (c) return { it, c }; } return null; };
  const liveOut = (callId, chunk) => {
    const f = findCall(callId); if (!f) return;
    let t = (outBuf.get(callId) || '') + chunk; if (t.length > 6000) t = '…' + t.slice(-6000); outBuf.set(callId, t);
    if (outTimer.has(callId)) return;
    outTimer.set(callId, setTimeout(() => { outTimer.delete(callId); const g = findCall(callId); if (!g) return; g.c.out = redact(outBuf.get(callId) || ''); emit({ t: 'patch', id: g.it.id, patch: { calls: g.it.calls } }); }, 100));
  };
  const endOut = callId => { clearTimeout(outTimer.get(callId)); outTimer.delete(callId); const g = findCall(callId); if (g && outBuf.has(callId)) { g.c.out = redact(outBuf.get(callId)); } outBuf.delete(callId); procs.delete(callId); };
  const MAX_UPLOAD = 500 * 1024 * 1024, MAX_INLINE = 60 * 1024;
  function uploadTarget(name) {
    const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';
    const dir = path.join(S.root, '.litecode', 'uploads'); fs.mkdirSync(dir, { recursive: true });
    let file = base, i = 1; while (fs.existsSync(path.join(dir, file))) { const e = path.extname(base); file = base.slice(0, base.length - e.length) + '-' + (++i) + e; }
    return { file, abs: path.join(dir, file) };
  }
  async function saveUploadStream(name, req) {   // streams to disk so big files do not fill memory
    const { file, abs } = uploadTarget(name); let n = 0;
    const out = fs.createWriteStream(abs);
    try {
      for await (const c of req) { n += c.length; if (n > MAX_UPLOAD) throw err(413, 'File too large (limit 500 MB)'); if (!out.write(c)) await new Promise(r => out.once('drain', r)); }
      await new Promise((res, rej) => { out.on('error', rej); out.end(res); });
    } catch (e) { out.destroy(); try { fs.unlinkSync(abs); } catch {} throw e; }
    return { name: file, path: '.litecode/uploads/' + file, size: n };
  }
  function saveUpload(name, buf) {
    const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';
    const dir = path.join(S.root, '.litecode', 'uploads'); fs.mkdirSync(dir, { recursive: true });
    let file = base, i = 1; while (fs.existsSync(path.join(dir, file))) { const e = path.extname(base); file = base.slice(0, base.length - e.length) + '-' + (++i) + e; }
    fs.writeFileSync(path.join(dir, file), buf);
    return { name: file, path: '.litecode/uploads/' + file, size: buf.length };
  }
  const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
  const mimeOf = f => MIME[path.extname(String(f)).toLowerCase()] || '';
  function validFiles(files) {
    const up = path.join(S.root, '.litecode', 'uploads'), out = [];
    for (const f of (Array.isArray(files) ? files : []).slice(0, 10)) {
      const rel = String(f && f.path || ''), abs = path.resolve(S.root, rel);
      if (!rel.startsWith('.litecode/uploads/') || path.relative(up, abs).startsWith('..') || path.isAbsolute(path.relative(up, abs))) continue;
      try { const st = fs.statSync(abs); if (st.isFile()) out.push({ name: String(f.name || path.basename(abs)).slice(0, 120), path: rel, size: st.size, abs }); } catch {}
    }
    return out;
  }
  /** Re-read attached images/PDFs from disk for the newest messages only (keeps chat files and token use small). */
  function hydrate(msgs) {
    let budget = 4; const out = msgs.slice();
    for (let i = out.length - 1; i >= 0 && budget > 0; i--) {
      const m = out[i]; if (m.role !== 'user' || !Array.isArray(m.atts) || !m.atts.length) continue;
      const images = [];
      for (const a of validFiles(m.atts)) {
        const mime = mimeOf(a.path); if (!mime || budget <= 0) continue;
        if (a.size > (mime === 'application/pdf' ? 25 : 8) * 1048576) continue;
        try { images.push({ mime, data: fs.readFileSync(a.abs).toString('base64') }); budget--; } catch {}
      }
      if (images.length) out[i] = { ...m, images };
    }
    return out;
  }
  const limitHit = () => { const l = S.cfg.limit || {}; return (l.cost > 0 && S.tokens.cost >= l.cost) ? `the cost limit ($${l.cost})` : (l.tokens > 0 && S.tokens.in + S.tokens.out >= l.tokens) ? `the token limit (${l.tokens.toLocaleString('en-US')})` : ''; };
  function describeFiles(list) {
    let out = '';
    for (const f of list) {
      const buf = fs.readFileSync(f.abs); const text = !buf.subarray(0, 4096).includes(0), mime = mimeOf(f.path);
      out += '\n\n[Attached file: ' + f.path + ' (' + buf.length + ' bytes)]';
      if (mime) out += mime === 'application/pdf' ? ' (PDF; also sent to you directly if the model supports it, otherwise read it with tools)' : ' (image; also sent to you directly if the model supports vision)';
      else if (text && buf.length <= MAX_INLINE) out += '\n```\n' + buf.toString('utf8') + '\n```';
      else if (text) out += ' (large text file; read it with the read tool)';
      else out += ' (binary file; use tools to inspect it, e.g. unzip -l for archives)';
    }
    return out;
  }
  async function send(text, files) {
    if (S.run) throw err(409, 'Already working. Stop it first.');
    text = String(text || '').trim();
    const vf = validFiles(files), att = vf.map(({ name, path: p, size }) => ({ name, path: p, size }));
    if (!text && !att.length) throw err(400, 'Empty message');
    const provider = ready();
    const hit = limitHit(); if (hit) throw err(400, `This chat reached ${hit}. Raise it in Settings → General, or start a new chat.`);
    const atts = vf.filter(f => mimeOf(f.path)).map(f => ({ name: f.name, path: f.path, mime: mimeOf(f.path) }));
    const shown = text; text = (text || 'Please look at the attached file(s).') + describeFiles(vf);
    const ac = new AbortController(); S.run = { ac };
    // Long thinking: LiteCode keeps waiting. After a quiet spell it offers "Keep waiting / Stop" (the model keeps working
    // meanwhile); it only gives up by itself after maxWaitMinutes of total silence.
    const STALL_MS = Math.max(0.05, Number(S.cfg.stallMinutes) || 5) * 60000, MAX_MS = Math.max(0.1, Number(S.cfg.maxWaitMinutes) || 30) * 60000;
    const wait = { since: null, snooze: 0, item: null };
    const clearStall = () => { if (wait.item) { removeItem(wait.item.id); wait.item = null; } };
    const modelEv = ev => {
      if (ev.t === 'model') { wait.since = ev.on ? Date.now() : null; wait.snooze = 0; if (!ev.on) clearStall(); }
      else if (ev.t === 'delta') { wait.since = Date.now(); wait.snooze = 0; clearStall(); }
    };
    S.run.stallKeep = () => { wait.snooze = Date.now(); clearStall(); };
    const stallTimer = setInterval(() => {
      if (wait.since == null || ac.signal.aborted) return;
      const now = Date.now(), idle = now - wait.since, mins = Math.max(1, Math.round(idle / 60000));
      if (idle >= MAX_MS) { addItem({ kind: 'error', text: `The model did not answer for ${Math.round(MAX_MS / 60000)} minutes, so LiteCode stopped waiting. Press retry to try again.` }); S.run.limited = true; ac.abort(); return; }
      if (now - Math.max(wait.since, wait.snooze) >= STALL_MS) { if (!wait.item) wait.item = addItem({ kind: 'stall', minutes: mins, maxMinutes: Math.round(MAX_MS / 60000) }); else if (wait.item.minutes !== mins) patchItem(wait.item.id, { minutes: mins }); }
    }, Math.min(10000, STALL_MS / 2));
    addItem({ kind: 'user', text: shown, files: att.length ? att : undefined }); emit({ t: 'running', running: true });
    // streaming: text arrives in pieces into a live item; the final text replaces it so nothing is shown twice
    const live = { text: null, thinking: null }, buf = { text: '', thinking: '' }, timers = {};
    const flushLive = k => { clearTimeout(timers[k]); timers[k] = null; if (live[k]) patchItem(live[k].id, { text: buf[k] }); };
    const onDelta = d => {
      const k = d.kind === 'thinking' ? 'thinking' : 'text'; if (!d.text) return;
      if (!live[k]) { buf[k] = ''; live[k] = addItem({ kind: k === 'text' ? 'assistant' : 'thought', text: '', live: true }); }
      buf[k] += d.text; if (!timers[k]) timers[k] = setTimeout(() => flushLive(k), 70);
    };
    const settle = (k, text) => {
      clearTimeout(timers[k]); timers[k] = null;
      if (live[k]) { const it = live[k]; live[k] = null; buf[k] = ''; if (text) patchItem(it.id, { text, live: false }); else removeItem(it.id); }
      else if (text) addItem({ kind: k === 'text' ? 'assistant' : 'thought', text });
    };
    const confirm = req => new Promise(resolve => {
      if (S.autoApprove && !req.danger) return resolve(true);
      if (!req.danger && (S.cfg.rules || []).some(r => ruleMatches(r, req))) return resolve(true);
      const rf = ruleFor(req);
      const item = addItem({ kind: 'confirm', req: { tool: req.tool, summary: req.summary, detail: req.detail, danger: !!req.danger, ...(rf ? { remember: rf.label } : {}) }, status: 'pending' });
      const done = v => { if (!S.pending.has(item.id)) return; S.pending.delete(item.id); patchItem(item.id, { status: v ? 'allowed' : 'denied' }); resolve(v); };
      S.pending.set(item.id, { done, kind: 'confirm', req });
      ac.signal.addEventListener('abort', () => done(false), { once: true });
    });
    const choose = ({ question, options }) => new Promise(resolve => {
      const item = addItem({ kind: 'question', question, options, answer: null });
      const done = v => { if (!S.pending.has(item.id)) return; S.pending.delete(item.id); if (typeof v === 'string') patchItem(item.id, { answer: v }); else patchItem(item.id, { answer: '' }); resolve(typeof v === 'string' ? v : null); };
      S.pending.set(item.id, { done, kind: 'question' });
      ac.signal.addEventListener('abort', () => done(null), { once: true });
    });
    const askTool = {
      name: 'ask_user', readOnly: true, auto: true,
      description: 'Ask the user to choose between options when a decision is theirs (a design choice, an ambiguous request). Provide 2-6 short, distinct options; the user can also type their own answer. Returns their choice.',
      parameters: { type: 'object', properties: { question: { type: 'string', description: 'The question to show.' }, options: { type: 'array', items: { type: 'string' }, description: '2-6 short choices.' } }, required: ['question', 'options'] },
      run: async ({ question, options }) => {
        if (typeof question !== 'string' || !question.trim()) throw new ToolError('question is required');
        if (!Array.isArray(options) || options.length < 2 || options.length > 6 || options.some(o => typeof o !== 'string' || !o.trim() || o.length > 200)) throw new ToolError('options must be 2-6 non-empty strings (max 200 chars each)');
        const c = await choose({ question: question.slice(0, 500), options });
        if (c == null) throw new ToolError('The user did not answer.');
        return { ok: true, choice: c.slice(0, 2000) };
      },
    };

    let ext = { tools: [], skills: [], errors: [], mcpServers: [], close() {} }, chat = null;
    const agentDefs = custom.loadAgents(S.root);
    const taskTool = {
      name: 'task', readOnly: true, auto: true,
      description: 'Delegate a focused job to a sub-agent that works in a fresh context and returns a written report. kind "explore" (default) is read-only; kind "general" can also edit files and run commands with the same user approvals. The sub-agent cannot see this conversation, so `prompt` must be self-contained.' + (agentDefs.length ? ' Custom agents (set `agent` to use one instead of `kind`): ' + agentDefs.map(a => `${a.name}${a.description ? ' - ' + a.description : ''}`).join('; ') + '.' : ''),
      parameters: { type: 'object', properties: { ...(agentDefs.length ? { agent: { type: 'string', enum: agentDefs.map(a => a.name) } } : {}), description: { type: 'string', description: 'Short title (3-6 words) shown to the user.' }, prompt: { type: 'string', description: 'Complete, self-contained instructions, including what to report back.' }, kind: { type: 'string', enum: ['explore', 'general'] } }, required: ['description', 'prompt'] },
      run: async ({ description, prompt, kind, agent }) => {
        const def = agent ? agentDefs.find(a => a.name === String(agent).toLowerCase()) : null;
        if (def) kind = def.mode;
        if (typeof description !== 'string' || !description.trim() || typeof prompt !== 'string' || !prompt.trim()) throw new ToolError('description and prompt are required');
        const readonlyOnly = S.cfg.mode === 'plan' || kind !== 'general';
        const item = addItem({ kind: 'subagent', title: description.trim().slice(0, 80), agent: def ? def.name : readonlyOnly ? 'explore' : 'general', status: 'run', calls: [], result: '' });
        const sd = createDispatcher({ root: S.root, mode: readonlyOnly ? 'readonly' : 'normal', autoApprove: false, desktop: 'off', confirm: req => confirm({ ...req, summary: '[sub-agent] ' + req.summary }), log, onOutput: liveOut, onProcess: (id, stop) => procs.set(id, stop), extraTools: readonlyOnly ? [] : ext.tools, onChange: ch => { S.undo.push(ch); S.redo = []; if (S.undo.length > 100) S.undo.shift(); }, afterEdit: afterEditHook });
        try {
          const o = await runAgent({
            chat, system: buildSystemPrompt({ workspaceName: path.basename(sd.root), mode: readonlyOnly ? 'readonly' : 'normal', sub: true, projectNotes: readNotes() + (def ? '\n\nYou are acting as the custom agent "' + def.name + '". Follow these instructions:\n' + def.body : '') }),
            task: String(prompt).slice(0, 20000), dispatch: sd.dispatch, tools: sd.tools, signal: ac.signal, maxSteps: 25,
            onEvent: ev => {
              modelEv(ev);
              if (ev.t === 'usage') return addUsage(provider, ev);
              if (ev.t === 'call') { item.calls.push({ id: ev.callId, name: ev.name, label: callLabel(ev.name, ev.args), status: 'run' }); emit({ t: 'patch', id: item.id, patch: { calls: item.calls } }); }
              else if (ev.t === 'result') { endOut(ev.callId); const c = item.calls.find(x => x.id === ev.callId); if (c) { c.status = ev.ok ? 'ok' : 'err'; if (ev.error) c.error = String(ev.error).slice(0, 300); emit({ t: 'patch', id: item.id, patch: { calls: item.calls } }); } }
            },
          });
          const text = (o.text || '(the sub-agent returned no report)').slice(0, 12000);
          patchItem(item.id, { status: 'ok', result: text });
          return { ok: true, report: text };
        } catch (e) { patchItem(item.id, { status: 'err', result: e.message }); throw e instanceof ToolError ? e : new ToolError('Sub-agent failed: ' + e.message); }
      },
    };

    (async () => {
      ext = { tools: [], skills: [], errors: [], mcpServers: [], close() {} };
      try {
        const baseChat = makeChat(provider, { effort: S.cfg.effort });
        const win = ctxWindow(provider), autoOn = S.cfg.autoCompact !== false;
        if (autoOn && S.lastIn > 0.8 * win && S.history.length >= 2) { try { await compactHistory(provider, ac.signal, true); } catch (e) { if (ac.signal.aborted) throw e; addItem({ kind: 'notice', text: 'Automatic compaction failed: ' + e.message }); } }
        chat = (m, t, sig, od) => baseChat(hydrate(m), t, sig, od);
        if (S.cfg.mode === 'chat') {
          const r = await chat([{ role: 'system', content: 'You are a helpful assistant. Answer clearly and concisely.' }, ...S.history, { role: 'user', content: text, ...(atts.length ? { atts } : {}) }], [], ac.signal, onDelta);
          addUsage(provider, r.usage); S.lastIn = (r.usage && r.usage.in) || 0;
          if (r.thinking) settle('thinking', r.thinking);
          settle('text', r.text || '(no reply)');
          S.history.push({ role: 'user', content: text, ...(atts.length ? { atts } : {}) }, { role: 'assistant', content: r.text || '' });
          return;
        }
        const mode = S.cfg.mode === 'plan' ? 'readonly' : 'normal';
        if (mode === 'normal' && S.cfg.autoCheckpoint !== false) {   // a safety net before the agent touches anything
          try { if (S.cp.available()) { const cp = S.cp.save('Before: ' + (shown || 'attached files').slice(0, 70)); if (cp) addItem({ kind: 'checkpoint', id: cp.id, label: cp.label }); } } catch (e) { addItem({ kind: 'notice', text: 'Could not save a checkpoint: ' + e.message }); }
        }
        try { ext = await X.buildExtensions({ skillsDir: skillsDir(), pluginsDir: pluginsDir(), state: { mcp: S.cfg.mcp, skillsOff: S.cfg.ext.skillsOff, plugins: S.cfg.ext.plugins }, mode, fetchImpl: fetch }); }
        catch (e) { addItem({ kind: 'notice', text: 'Extensions could not load: ' + e.message }); }
        for (const er of ext.errors) addItem({ kind: 'notice', text: `Connector "${er.server}" is unavailable: ${er.error}` });
        const d = createDispatcher({ root: S.root, mode, autoApprove: false, desktop: S.cfg.desktop, confirm, log, onOutput: liveOut, onProcess: (id, stop) => procs.set(id, stop), extraTools: [askTool, taskTool, ...ext.tools], onChange: ch => { S.undo.push(ch); S.redo = []; if (S.undo.length > 100) S.undo.shift(); }, afterEdit: afterEditHook });
        const groups = { cur: null };
        const o = await runAgent({
          chat, system: buildSystemPrompt({ workspaceName: path.basename(d.root), mode, desktop: S.cfg.desktop, skills: ext.skills, mcpServers: ext.mcpServers, projectNotes: readNotes(), canDelegate: true }),
          shouldCompact: u => autoOn && (u.in || 0) > 0.8 * win,
          compact: async (msgs, task) => { try { const sum = await summarize(provider, msgs, ac.signal); S.lastIn = 0; addItem({ kind: 'divider', text: 'Compacted automatically' }); return [msgs[0], { role: 'user', content: 'Summary of the work so far in this task:\n' + sum }, { role: 'assistant', content: 'Understood. I will continue from this summary.' }, { role: 'user', content: 'Continue with the original request:\n' + task }]; } catch (e) { if (ac.signal.aborted) throw e; addItem({ kind: 'notice', text: 'Automatic compaction failed: ' + e.message }); return null; } },
          task: text, taskExtra: atts.length ? { atts } : {}, history: S.history, dispatch: d.dispatch, tools: d.tools, signal: ac.signal,
          onEvent: ev => {
            if (ev.t === 'usage') { S.lastIn = ev.in || 0; return addUsage(provider, ev); }
            modelEv(ev);
            if (ev.t === 'delta') return onDelta(ev);
            if (ev.t === 'thinking') { groups.cur = null; settle('thinking', ev.text); }
            else if (ev.t === 'note') { groups.cur = null; settle('text', ev.text); }
            else if (ev.t === 'call') {
              if (ev.name === 'ask_user' || ev.name === 'task') return;
              const call = { id: ev.callId, name: ev.name, label: callLabel(ev.name, ev.args), status: 'run' };
              const last = S.items[S.items.length - 1];
              if (groups.cur && last && last.id === groups.cur) { last.calls.push(call); emit({ t: 'patch', id: last.id, patch: { calls: last.calls } }); }
              else { const it = addItem({ kind: 'tools', calls: [call] }); groups.cur = it.id; }
            } else if (ev.t === 'result') {
              endOut(ev.callId);
              const g = S.items.find(i => i.kind === 'tools' && i.calls.some(c => c.id === ev.callId)); if (!g) return;
              const c = g.calls.find(x => x.id === ev.callId); c.status = ev.ok ? 'ok' : 'err'; if (ev.error) c.error = String(ev.error).slice(0, 300);
              emit({ t: 'patch', id: g.id, patch: { calls: g.calls } });
            }
          },
        });
        if (o.text) settle('text', o.text);
        else if (o.empty) addItem({ kind: 'notice', text: 'The model kept thinking without answering. Try again, or lower the thinking level.' });
        S.history.push({ role: 'user', content: text, ...(atts.length ? { atts } : {}) }, { role: 'assistant', content: o.text || '' });
      } catch (e) {
        if (e.name === 'AbortError' || ac.signal.aborted) { if (!S.run.limited) addItem({ kind: 'notice', text: 'Stopped.' }); }
        else addItem({ kind: 'error', text: e.message });
      } finally {
        clearInterval(stallTimer); clearStall();
        for (const k of ['thinking', 'text']) { if (live[k]) settle(k, buf[k]); }   // keep what streamed before a stop or error
        try { ext.close(); } catch {}
        S.run = null; persist(); emit({ t: 'running', running: false });
        if (!ac.signal.aborted) runHooks('onFinish', {});
        drainQueue(ac.signal.aborted);
      }
    })();
    return { ok: true };
  }

  const ctxWindow = p => +p.contextWindow || 128000;
  const clip = (t, n) => { t = String(t == null ? '' : t); return t.length > n ? t.slice(0, n) + ' …[cut]' : t; };
  function transcript(msgs) {
    const lines = msgs.filter(m => m.role !== 'system').map(m => m.role === 'tool' ? `[result of ${m.name || 'tool'}] ${clip(m.content, 1200)}`
      : m.role === 'assistant' ? 'Assistant: ' + clip(m.content, 2000) + (m.tool_calls && m.tool_calls.length ? '\n[called: ' + m.tool_calls.map(c => c.name + ' ' + clip(typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments), 300)).join('; ') + ']' : '')
      : 'User: ' + clip(m.content, 3000));
    const all = lines.join('\n\n'); return all.length > 70000 ? '…[earlier part cut]\n' + all.slice(-70000) : all;
  }
  async function summarize(provider, msgs, signal) {
    const r = await makeChat(provider, { effort: 'low' })([{ role: 'system', content: 'You compress a working session so it can continue from your summary alone. Write a faithful, concise summary: the user\'s goals, decisions made, files created or changed (with paths), commands run and their outcomes, errors and how they were solved, and what is still open. Keep exact names, paths and numbers.' }, { role: 'user', content: 'Conversation to summarize:\n\n' + transcript(msgs) + '\n\nWrite the summary now.' }], [], signal);
    addUsage(provider, r.usage); if (!r.text) throw new Error('The model returned no summary.'); return r.text;
  }
  /** Messages typed while the agent is busy wait here and run one after another. */
  const queueView = () => S.queue.map(q => ({ id: q.id, text: q.text, files: (q.files || []).length }));
  function drainQueue(stopped) {
    if (stopped) S.queue = [];
    if (!S.queue.length || S.run) { emit({ t: 'queue', queue: queueView() }); return; }
    const n = S.queue.shift(); emit({ t: 'queue', queue: queueView() });
    try { send(n.text, n.files); } catch (e) { S.queue = []; emit({ t: 'queue', queue: [] }); addItem({ kind: 'error', text: e.message }); }
  }
  async function compact(auto) {
    if (S.run) throw err(409, 'Wait for the current task to finish.');
    if (S.history.length < 2) throw err(400, 'Nothing to compact yet.');
    const provider = ready(), ac = new AbortController(); S.run = { ac }; emit({ t: 'running', running: true });
    try { await compactHistory(provider, ac.signal, auto); } finally { S.run = null; persist(); emit({ t: 'running', running: false }); }
    return { ok: true };
  }
  async function compactHistory(provider, signal, auto) {
    const text = await summarize(provider, S.history, signal);
    S.history = [{ role: 'user', content: 'Summary of the earlier conversation:\n' + text }, { role: 'assistant', content: 'Understood. I will continue from this summary.' }];
    S.lastIn = 0; addItem({ kind: 'divider', text: auto ? 'Compacted automatically' : 'Compacted' });
  }

  /* ------------------------------- helpers ------------------------------- */
  const need = (b, k) => { if (b[k] === undefined || b[k] === null) throw err(400, `Missing ${k}`); return b[k]; };
  const toItems = history => history.map((m, i) => ({ id: 'h' + i, kind: m.role === 'user' ? 'user' : 'assistant', text: m.content }));
  const nameOf = s => String(s || '').trim();
  function mergeSecrets(incoming, existing) { const out = {}; for (const [k, v] of Object.entries(incoming || {})) out[k] = v === MASK ? (existing || {})[k] ?? '' : String(v); return out; }
  function cleanServer(s, old) {
    const name = nameOf(s.name); if (!name) throw err(400, 'Give the connector a name');
    if (s.type === 'http') {
      let u; try { u = new URL(s.url); } catch { throw err(400, 'Invalid URL'); } if (!/^https?:$/.test(u.protocol)) throw err(400, 'Only http(s) URLs are allowed');
      return { name, type: 'http', url: String(s.url), headers: mergeSecrets(s.headers, old && old.headers), ask: s.ask !== false, enabled: s.enabled !== false };
    }
    if (!nameOf(s.command)) throw err(400, 'Give a command to run');
    const args = Array.isArray(s.args) ? s.args.map(String) : String(s.args || '').split(/\s+/).filter(Boolean);
    return { name, type: 'stdio', command: nameOf(s.command), args, env: mergeSecrets(s.env, old && old.env), ask: s.ask !== false, enabled: s.enabled !== false };
  }
  const realProvider = i => { const p = S.cfg.providers[i]; if (!p) throw err(400, 'Unknown provider'); return cfgMod.activeProvider({ providers: [p], active: 0 }); };
  function listDirs(p) {
    if (!p) {
      const out = [{ name: os.homedir(), path: os.homedir() }];
      if (process.platform === 'win32') for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') { try { fs.accessSync(l + ':\\'); out.push({ name: l + ':\\', path: l + ':\\' }); } catch {} }
      else out.push({ name: '/', path: '/' });
      return { path: '', parent: null, dirs: out };
    }
    const abs = path.resolve(p);
    const dirs = fs.readdirSync(abs, { withFileTypes: true }).filter(e => { try { return e.isDirectory() || (e.isSymbolicLink() && fs.statSync(path.join(abs, e.name)).isDirectory()); } catch { return false; } })
      .filter(e => !e.name.startsWith('.') && e.name !== 'node_modules').map(e => ({ name: e.name, path: path.join(abs, e.name) })).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })).slice(0, 500);
    const parent = path.dirname(abs);
    return { path: abs, parent: parent === abs ? '' : parent, dirs };
  }
  function listFiles(q) {
    const out = [], needle = String(q || '').toLowerCase(); let n = 0;
    (function walk(dir, depth) {
      if (out.length >= 30 || n > 6000 || depth > 6) return;
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name === 'node_modules' || e.name === '.git' || e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name); n++;
        if (e.isDirectory()) walk(full, depth + 1);
        else { const rel = path.relative(S.root, full).split(path.sep).join('/'); if (!needle || rel.toLowerCase().includes(needle)) out.push(rel); if (out.length >= 30) return; }
      }
    })(S.root, 0);
    return out;
  }
  async function testServer(s) {
    const r = await openServers([s], { timeoutMs: 60000 }); r.close();
    return r.errors.length ? { ok: false, error: r.errors[0].error } : { ok: true, tools: r.tools.map(t => t.tool) };
  }

  /* --------------------------------- API --------------------------------- */
  const api = {
    'GET /api/state': () => snapshot(),
    'GET /api/ping': () => ({ ok: true, version: VERSION }),
    'POST /api/send': b => send(b.text, b.files),
    'POST /api/stop': () => { S.queue = []; emit({ t: 'queue', queue: [] }); if (S.run) S.run.ac.abort(); return { ok: true }; },
    'POST /api/servers': () => { if (!remoteHub) throw err(400, 'Not available on a server.'); return { servers: (S.cfg.servers || []).map(serverView) }; },
    'POST /api/servers/save': b => {
      if (!remoteHub) throw err(400, 'Not available on a server.');
      let v; try { v = require('./remote').validate(b); } catch (e) { throw err(400, e.message); }
      const list = S.cfg.servers || [], name = String(b.name || '').trim().slice(0, 60) || v.host;
      const id = b.id && list.some(x => x.id === b.id) ? b.id : 's' + crypto.randomBytes(5).toString('hex');
      const rec = { id, name, host: v.host, port: v.port, identity: v.identity, folder: v.folder, sendProviders: !!b.sendProviders };
      S.cfg.servers = list.some(x => x.id === id) ? list.map(x => (x.id === id ? rec : x)) : [...list, rec]; save(); return { server: serverView(rec) };
    },
    'POST /api/servers/remove': b => { if (!remoteHub) throw err(400, 'Not available on a server.'); remoteHub.disconnect(String(b.id)); S.cfg.servers = (S.cfg.servers || []).filter(x => x.id !== b.id); save(); return { ok: true }; },
    'POST /api/servers/connect': b => {
      if (!remoteHub) throw err(400, 'Not available on a server.');
      const rec = (S.cfg.servers || []).find(x => x.id === b.id); if (!rec) throw err(404, 'Unknown server.');
      remoteHub.connect(rec, { trust: !!b.trust }).catch(() => {});   // progress and errors arrive as 'remote' events
      return { ok: true };
    },
    'POST /api/servers/disconnect': b => { if (!remoteHub) throw err(400, 'Not available on a server.'); return { ok: remoteHub.disconnect(String(b.id)) }; },
    'POST /api/preview/open': b => preview.open({ kind: b.kind === 'port' ? 'port' : 'static', path: b.path, port: b.port }),
    'POST /api/preview/detect': async () => ({ ports: await preview.detect(), entry: preview.findEntry(S.root) }),
    'POST /api/kill': b => { const stop = procs.get(String(need(b, 'callId'))); if (!stop) throw err(404, 'That command is not running any more.'); stop(); return { ok: true }; },
    'POST /api/queue': b => {
      if (!S.run) return send(b.text, b.files);
      const text = String(b.text || '').trim(); const files = validFiles(b.files).map(({ name, path: p, size }) => ({ name, path: p, size }));
      if (!text && !files.length) throw err(400, 'Empty message');
      if (S.queue.length >= 5) throw err(400, 'Up to 5 messages can wait. Stop the agent or wait for it.');
      S.queue.push({ id: 'q' + (++S.qseq), text, files }); emit({ t: 'queue', queue: queueView() }); return { ok: true, queued: true };
    },
    'POST /api/queue/remove': b => { S.queue = S.queue.filter(q => q.id !== b.id); emit({ t: 'queue', queue: queueView() }); return { ok: true }; },
    'POST /api/chats/rename': b => {
      const id = String(need(b, 'id')), title = String(b.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (id === S.chatId) { S.meta.title = title || null; if (S.history.length) persist(); else emit({ t: 'chats', chats: chats() }); }
      else { const c = store.load(id); if (!c) throw err(404, 'Chat not found'); store.patch(id, { title: title || store.titleOf(c.history), customTitle: !!title }); emit({ t: 'chats', chats: chats() }); }
      return { ok: true };
    },
    'POST /api/chats/pin': b => {
      const id = String(need(b, 'id')), pinned = b.pinned === true;
      if (id === S.chatId) { S.meta.pinned = pinned; if (S.history.length) persist(); } else { if (!store.patch(id, { pinned })) throw err(404, 'Chat not found'); }
      emit({ t: 'chats', chats: chats() }); return { ok: true };
    },
    'POST /api/chats/fork': b => {
      if (S.run) throw err(409, 'Stop the current task first.');
      const id = String(need(b, 'id')); if (id === S.chatId && S.history.length) persist();
      const c = store.load(id); if (!c) throw err(404, 'Chat not found');
      const nid = store.newId(), items = (Array.isArray(c.items) ? c.items : []).map(i => i.status === 'pending' ? { ...i, status: 'denied' } : i);
      store.save({ id: nid, title: 'Fork of ' + (c.title || 'chat'), customTitle: true, pinned: false, history: JSON.parse(JSON.stringify(c.history)), items, tokens: c.tokens || { in: 0, out: 0, cost: 0 } });
      return api['POST /api/chats/open']({ id: nid });
    },
    'POST /api/respond': b => {
      const p = S.pending.get(need(b, 'id')); if (!p) throw err(404, 'That request is no longer waiting.');
      if (p.kind === 'confirm') { if (b.always && b.allow) { S.autoApprove = true; sendCfg(); } if (b.remember && b.allow) { const r = ruleFor(p.req); if (r) addRule(r); } p.done(b.allow === true); }
      else p.done(typeof b.choice === 'string' && b.choice.trim() ? b.choice.trim().slice(0, 2000) : null);
      return { ok: true };
    },
    'POST /api/cfg': b => {
      const p = b.patch || {}, c = S.cfg;
      if (['agent', 'plan', 'chat'].includes(p.mode)) c.mode = p.mode;
      if (['auto', 'low', 'medium', 'high', 'max'].includes(p.effort)) c.effort = p.effort;
      if (['dark', 'light', 'system'].includes(p.appearance)) c.appearance = p.appearance;
      if (['purple', 'green', 'amber', 'blue', 'pink', 'red'].includes(p.accent)) c.accent = p.accent;
      if (['off', 'ask', 'auto'].includes(p.desktop)) c.desktop = p.desktop;
      if (['full', 'simple'].includes(p.view)) c.view = p.view;
      if (typeof p.sidebar === 'boolean') c.sidebar = p.sidebar;
      if (typeof p.checkUpdates === 'boolean') c.checkUpdates = p.checkUpdates;
      if (typeof p.autoCheckpoint === 'boolean') c.autoCheckpoint = p.autoCheckpoint;
      if (typeof p.autoFormat === 'boolean') c.autoFormat = p.autoFormat;
      if (typeof p.autoChecks === 'boolean') c.autoChecks = p.autoChecks;
      if (typeof p.autoCompact === 'boolean') c.autoCompact = p.autoCompact;
      if (p.limit && typeof p.limit === 'object') c.limit = { cost: Math.min(1e6, Math.max(0, +p.limit.cost || 0)), tokens: Math.min(1e12, Math.max(0, Math.floor(+p.limit.tokens || 0))) };
      if (typeof p.autoApprove === 'boolean') S.autoApprove = p.autoApprove;
      if (Number.isInteger(p.active) && c.providers[p.active]) c.active = p.active;
      save(); sendCfg(); return { ok: true };
    },
    'POST /api/model': b => { const p = S.cfg.providers[S.cfg.active]; if (!p) throw err(400, 'No provider'); p.model = nameOf(need(b, 'model')); save(); sendCfg(); return { ok: true }; },
    'POST /api/providers/save': b => {
      const q = need(b, 'provider'), type = ['openai', 'anthropic', 'gemini'].includes(q.type) ? q.type : 'openai';
      let u; try { u = new URL(q.baseUrl); } catch { throw err(400, 'Base URL is not valid'); } if (!/^https?:$/.test(u.protocol)) throw err(400, 'Base URL must be http(s)');
      const old = Number.isInteger(b.index) ? S.cfg.providers[b.index] : null;
      const p = { name: nameOf(q.name) || 'Provider', type, baseUrl: String(q.baseUrl).replace(/\/+$/, ''), model: nameOf(q.model), apiKey: q.apiKey ? String(q.apiKey).trim() : old ? old.apiKey : '' };
      if (!p.model) throw err(400, 'Choose a model name');
      if (q.contextWindow !== '' && q.contextWindow != null && +q.contextWindow >= 1000) p.contextWindow = Math.min(1e7, Math.floor(+q.contextWindow));
      if (q.priceIn !== '' && q.priceIn != null && !isNaN(+q.priceIn)) p.priceIn = +q.priceIn; if (q.priceOut !== '' && q.priceOut != null && !isNaN(+q.priceOut)) p.priceOut = +q.priceOut;
      if (old) S.cfg.providers[b.index] = p; else { S.cfg.providers.push(p); S.cfg.active = S.cfg.providers.length - 1; }
      save(); sendCfg(); return { ok: true };
    },
    'POST /api/providers/remove': b => { const i = need(b, 'index'); if (!S.cfg.providers[i]) throw err(400, 'Unknown provider'); S.cfg.providers.splice(i, 1); S.cfg.active = 0; save(); sendCfg(); return { ok: true }; },
    'POST /api/providers/models': async b => {
      const p = b.provider ? { ...b.provider, apiKey: b.provider.apiKey || (Number.isInteger(b.index) ? realProvider(b.index).apiKey : '') } : realProvider(b.index ?? S.cfg.active);
      try { return { ok: true, models: await listModels(p, { signal: AbortSignal.timeout(20000) }) }; } catch (e) { return { ok: false, error: e.message }; }
    },
    'POST /api/providers/test': async b => {
      const p = realProvider(need(b, 'index'));
      try { const r = await makeChat(p, { effort: 'auto' })([{ role: 'user', content: 'Reply with the single word: ok' }], [], AbortSignal.timeout(30000)); return { ok: true, reply: (r.text || '').slice(0, 60) }; } catch (e) { return { ok: false, error: e.message }; }
    },
    'POST /api/mcp/save': b => {
      const old = Number.isInteger(b.index) ? S.cfg.mcp[b.index] : null, s = cleanServer(need(b, 'server'), old);
      if (old) S.cfg.mcp[b.index] = s; else { S.cfg.mcp = S.cfg.mcp.filter(x => x.name !== s.name); S.cfg.mcp.push(s); }
      save(); sendCfg(); return { ok: true };
    },
    'POST /api/mcp/add-preset': b => {
      const label = need(b, 'label'), tok = nameOf(need(b, 'token')); const pr = cfgMod.CONNECTOR_PRESETS[label]; if (!pr) throw err(400, 'Unknown preset');
      if (!tok) throw err(400, 'Paste your token');
      const s = JSON.parse(JSON.stringify(pr)); const { secret } = s; delete s.hint; delete s.secret;
      const k = secret.split('.'); let t = s; while (k.length > 1) t = t[k.shift()]; t[k[0]] = String(t[k[0]]).replace('TOKEN', tok);
      S.cfg.mcp = S.cfg.mcp.filter(x => x.name !== s.name); S.cfg.mcp.push({ ...s, ask: true, enabled: true }); save(); sendCfg(); return { ok: true, index: S.cfg.mcp.length - 1 };
    },
    'POST /api/mcp/remove': b => { const i = need(b, 'index'); if (!S.cfg.mcp[i]) throw err(400, 'Unknown connector'); S.cfg.mcp.splice(i, 1); save(); sendCfg(); return { ok: true }; },
    'POST /api/mcp/test': b => { const s = S.cfg.mcp[need(b, 'index')]; if (!s) throw err(400, 'Unknown connector'); return testServer(s); },
    'GET /api/skills': () => { const off = new Set(S.cfg.ext.skillsOff); return { skills: X.scanSkills(skillsDir(), 'user').map(s => ({ id: s.id, name: s.name, description: s.description, enabled: !off.has(s.id) })), dir: skillsDir() }; },
    'POST /api/skills/create': b => { try { X.saveSkill(skillsDir(), { name: b.name, description: b.description, body: b.body }); } catch (e) { throw err(400, e.message); } return { ok: true }; },
    'POST /api/skills/import': b => { try { return { ok: true, name: X.importSkillFolder(skillsDir(), path.resolve(String(need(b, 'path')))) }; } catch (e) { throw err(400, e.message); } },
    'POST /api/skills/delete': b => { try { X.deleteSkill(skillsDir(), need(b, 'name')); } catch (e) { throw err(400, e.message); } S.cfg.ext.skillsOff = S.cfg.ext.skillsOff.filter(x => x !== b.name); save(); return { ok: true }; },
    'POST /api/skills/toggle': b => { const id = String(need(b, 'id')), a = new Set(S.cfg.ext.skillsOff); a.has(id) ? a.delete(id) : a.add(id); S.cfg.ext.skillsOff = [...a]; save(); return { ok: true }; },
    'GET /api/plugins': () => ({ dir: pluginsDir(), plugins: X.listPlugins(pluginsDir()).map(p => ({ name: p.name, version: p.version, description: p.description, skills: p.skills.length, enabled: S.cfg.ext.plugins[p.name]?.enabled !== false, servers: p.servers.map(s => ({ name: s.name, enabled: S.cfg.ext.plugins[p.name]?.servers?.[s.name] === true })) })) }),
    'POST /api/plugins/install': b => { try { return { ok: true, name: X.installPlugin(pluginsDir(), path.resolve(String(need(b, 'path')))) }; } catch (e) { throw err(400, e.message); } },
    'POST /api/plugins/remove': b => { try { X.removePlugin(pluginsDir(), need(b, 'name')); } catch (e) { throw err(400, e.message); } delete S.cfg.ext.plugins[b.name]; save(); return { ok: true }; },
    'POST /api/plugins/toggle': b => {
      const n = String(need(b, 'name')); if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(n)) throw err(400, 'Bad name');
      const st = S.cfg.ext.plugins[n] = S.cfg.ext.plugins[n] || {}; st.servers = st.servers || {};
      if (b.server) st.servers[b.server] = st.servers[b.server] !== true; else st.enabled = st.enabled === false;
      save(); return { ok: true };
    },
    'POST /api/chats/new': () => { if (S.run) throw err(409, 'Stop the current task first.'); resetChat(); return { ok: true }; },
    'POST /api/chats/open': b => {
      if (S.run) throw err(409, 'Stop the current task first.');
      const c = store.load(need(b, 'id')); if (!c) throw err(404, 'Chat not found');
      S.chatId = c.id; S.history = c.history; S.items = Array.isArray(c.items) && c.items.length ? c.items : toItems(c.history); S.tokens = c.tokens || { in: 0, out: 0, cost: 0 }; S.slots = c.slots && typeof c.slots === 'object' ? c.slots : {}; S.undo = []; S.redo = []; S.lastIn = 0; S.meta = { title: c.customTitle ? c.title : null, pinned: !!c.pinned }; S.queue = []; emit({ t: 'queue', queue: [] }); S.seq = S.items.length + 1000;
      emit({ t: 'chat', chatId: S.chatId, items: S.items, tokens: S.tokens }); return { ok: true };
    },
    'POST /api/chats/delete': b => { const id = need(b, 'id'); store.remove(id); if (id === S.chatId && !S.run) resetChat(); else emit({ t: 'chats', chats: chats() }); return { ok: true }; },
    'POST /api/undo': () => {
      if (S.run) throw err(409, 'Stop the current task first.');
      const u = S.undo.pop(); if (!u) throw err(400, 'Nothing to undo (only file edits the agent made in this chat).');
      { let cur = null; try { cur = fs.readFileSync(u.abs); } catch {} S.redo.push({ path: u.path, abs: u.abs, before: u.before, after: cur }); }
      if (u.before === null) { fs.unlinkSync(u.abs); addItem({ kind: 'notice', text: `Undid: removed ${u.path} (created by the agent)` }); }
      else { fs.writeFileSync(u.abs, u.before); addItem({ kind: 'notice', text: `Undid: restored ${u.path}` }); }
      return { ok: true, more: S.undo.length };
    },
    'POST /api/new-window': () => { if (!onNewWindow) throw err(400, 'Extra windows are only available in the LiteCode app.'); onNewWindow(S.root); return { ok: true }; },
    'POST /api/stall': () => { if (!S.run || !S.run.stallKeep) throw err(400, 'Nothing is waiting.'); S.run.stallKeep(); return { ok: true }; },
    'POST /api/redo': () => {
      if (S.run) throw err(409, 'Stop the current task first.');
      const r = S.redo.pop(); if (!r) throw err(400, 'Nothing to redo.');
      if (r.after === null) { try { fs.unlinkSync(r.abs); } catch {} } else { fs.mkdirSync(path.dirname(r.abs), { recursive: true }); fs.writeFileSync(r.abs, r.after); }
      S.undo.push({ path: r.path, abs: r.abs, before: r.before }); addItem({ kind: 'notice', text: `Redid: ${r.path}` });
      return { ok: true, more: S.redo.length };
    },
    'POST /api/rules/add': b => {
      const tool = String(b.tool || ''), value = String(b.value || '').trim();
      if (!['bash', 'files', 'webfetch', 'mcp'].includes(tool)) throw err(400, 'Unknown rule type');
      if (!value || value.length > 300) throw err(400, 'Give the rule a value (max 300 characters).');
      if (tool === 'bash' && (value.replace(/\*$/, '').trim() === '' || CHAIN.test(value.replace(/\*$/, '')))) throw err(400, 'A command rule needs a real command (optionally ending in *) without ; | & > < $ ( ) characters.');
      addRule({ tool, value }); return { ok: true };
    },
    'POST /api/rules/remove': b => { const i = Number(need(b, 'index')); if (!Array.isArray(S.cfg.rules) || !S.cfg.rules[i]) throw err(400, 'No such rule'); S.cfg.rules.splice(i, 1); save(); sendCfg(); return { ok: true }; },
    'POST /api/rules/clear': () => { S.cfg.rules = []; save(); sendCfg(); return { ok: true }; },
    'GET /api/checkpoints': () => ({ available: S.cp.available(), branch: S.cp.branch(), list: S.cp.available() ? S.cp.list() : [] }),
    'POST /api/checkpoints/save': b => { if (S.run) throw err(409, 'Wait for the current task to finish.'); try { const cp = S.cp.save(String(b.label || 'Manual checkpoint').slice(0, 100)); return { ok: true, saved: !!cp, id: cp && cp.id }; } catch (e) { throw err(400, e.message); } },
    'POST /api/checkpoints/preview': b => { try { return { ok: true, changes: S.cp.diff(String(need(b, 'id'))).map(({ status, path: p }) => ({ status, path: p })) }; } catch (e) { throw err(400, e.message); } },
    'POST /api/checkpoints/restore': b => {
      if (S.run) throw err(409, 'Stop the current task first.');
      try { const r = S.cp.restore(String(need(b, 'id'))); S.undo = []; addItem({ kind: 'notice', text: `Restored a checkpoint: ${r.restored.length} file(s) put back, ${r.removed.length} removed.${r.safety ? ' Your previous state was saved as a checkpoint too.' : ''}` }); persist(); return { ok: true, ...r }; }
      catch (e) { throw err(400, e.message); }
    },
    'POST /api/undo-file': b => {
      if (S.run) throw err(409, 'Stop the current task first.');
      const p = String(need(b, 'path')), first = S.undo.find(u => u.path === p); if (!first) throw err(400, 'No recorded change for that file.');
      if (first.before === null) { try { fs.unlinkSync(first.abs); } catch {} addItem({ kind: 'notice', text: `Undid: removed ${p} (created by the agent)` }); }
      else { fs.writeFileSync(first.abs, first.before); addItem({ kind: 'notice', text: `Undid: restored ${p}` }); }
      S.undo = S.undo.filter(u => u.path !== p); return { ok: true };
    },
    'GET /api/changes': () => {
      const by = new Map(); for (const u of S.undo) if (!by.has(u.path)) by.set(u.path, u);   // earliest saved state per file
      const files = [];
      for (const [p, u] of by) {
        let now = null; try { now = fs.readFileSync(u.abs); } catch {}
        const bin = (u.before && u.before.includes(0)) || (now && now.includes(0));
        files.push({ path: p, created: u.before === null, deleted: now === null, diff: bin ? '(binary file)' : lineDiff(u.before === null ? '' : u.before.toString('utf8'), now === null ? '' : now.toString('utf8'), { context: 3, maxLines: 300 }) });
      }
      return { files };
    },
    // Edit / retry any earlier prompt. The old answer is kept as another version you can flip back to with the < > arrows.
    'POST /api/retry': b => {
      if (S.run) throw err(409, 'Wait for the current task to finish.');
      let ui = Number.isInteger(b.ui) ? b.ui : -1; if (ui < 0) for (let i = S.items.length - 1; i >= 0; i--) if (S.items[i].kind === 'user') { ui = i; break; }
      const hi = historyIndex(ui);
      ready();
      const u = S.items[ui], text = typeof b.text === 'string' && b.text.trim() ? b.text.trim() : u.text, files = u.files || [];
      const slot = S.slots[ui] || (S.slots[ui] = { vs: [], cur: -1 });
      const snap = captureTail(ui, hi);
      if (slot.cur >= 0) slot.vs[slot.cur] = snap; else { slot.vs.push(snap); }
      for (const k of Object.keys(S.slots)) if (Number(k) > ui) delete S.slots[k];
      slot.vs.push(null); slot.cur = slot.vs.length - 1;
      S.items.length = ui; S.history.length = hi;
      emit({ t: 'chat', chatId: S.chatId, items: S.items, tokens: S.tokens });
      return send(text, files);
    },
    'POST /api/version': b => {
      if (S.run) throw err(409, 'Wait for the current task to finish.');
      const ui = Number(b.ui), slot = S.slots[ui], to = Number(b.to);
      if (!slot || !Number.isInteger(to) || to < 0 || to >= slot.vs.length || to === slot.cur) throw err(400, 'That version does not exist.');
      const hi = historyIndex(ui);
      slot.vs[slot.cur] = captureTail(ui, hi);
      for (const k of Object.keys(S.slots)) if (Number(k) > ui) delete S.slots[k];
      const t = slot.vs[to]; if (!t) throw err(400, 'That version is not available.');
      S.items = S.items.slice(0, ui).concat(t.items); S.history = S.history.slice(0, hi).concat(t.history);
      Object.assign(S.slots, t.deeper || {}); slot.vs[to] = null; slot.cur = to;
      let mx = S.seq; for (const it of S.items) { const n = parseInt(String(it.id).slice(1), 10); if (n > mx) mx = n; } S.seq = mx;
      for (const [k, sl] of Object.entries(S.slots)) { const it = S.items[Number(k)]; if (it && it.kind === 'user') it.ver = { n: sl.vs.length, cur: sl.cur }; }
      persist(); emit({ t: 'chat', chatId: S.chatId, items: S.items, tokens: S.tokens });
      return { ok: true };
    },
    'POST /api/chats/search': b => {
      const q = String(b.q || '').trim().toLowerCase(); if (q.length < 2) return { results: [] };
      const results = [];
      for (const c of store.list()) {
        const j = store.load(c.id); if (!j) continue;
        let hit = null;
        for (const m of j.history) { const t = typeof m.content === 'string' ? m.content.split('\n\n[Attached file:')[0] : ''; const k = t.toLowerCase().indexOf(q); if (k >= 0) { hit = (k > 30 ? '…' : '') + t.slice(Math.max(0, k - 30), k + 90).replace(/\s+/g, ' '); break; } }
        if (!hit && c.title.toLowerCase().includes(q)) hit = c.title;
        if (hit) results.push({ id: c.id, title: c.title, snippet: hit });
        if (results.length >= 30) break;
      }
      return { results };
    },
    'GET /api/update': async () => {
      if (S.cfg.checkUpdates === false) return { enabled: false };
      let repo = process.env.LITECODE_REPO || ''; if (!repo) { const r = require('../package.json').repository; const u = typeof r === 'string' ? r : r && r.url; const m = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u || ''); if (m) repo = m[1]; }
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { enabled: false };
      if (S.updateCache && Date.now() - S.updateCache.at < 6 * 3600e3) return S.updateCache.v;
      let v = { enabled: true, current: VERSION, newer: false };
      try {
        const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { 'User-Agent': 'LiteCode', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(5000) });
        if (r.ok) { const j = await r.json(), latest = String(j.tag_name || '').replace(/^v/i, ''); const cmp = (a, c) => { const x = a.split('.').map(n => parseInt(n) || 0), y = c.split('.').map(n => parseInt(n) || 0); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; }; v = { enabled: true, current: VERSION, latest, newer: !!latest && cmp(latest, VERSION) > 0, url: String(j.html_url || '') }; }
      } catch {}
      S.updateCache = { at: Date.now(), v }; return v;
    },
    'POST /api/compact': () => compact(false),
    'POST /api/export': b => {
      if (!S.history.length) throw err(400, 'Nothing to export yet.');
      const name = nameOf(b.name) || `litecode-chat-${new Date().toISOString().slice(0, 10)}.md`, f = path.resolve(S.root, name), rel = path.relative(S.root, f);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw err(400, 'Export into the working folder only.');
      fs.writeFileSync(f, `# ${store.titleOf(S.history)}\n\n` + S.history.map(m => (m.role === 'user' ? '## You\n\n' : '## LiteCode\n\n') + m.content).join('\n\n') + '\n');
      return { ok: true, path: rel };
    },
    'POST /api/export-html': () => {
      if (!S.items.length) throw err(400, 'Nothing to share yet.');
      const esc = t => String(redact(String(t == null ? '' : t))).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const rows = S.items.map(it => {
        if (it.kind === 'user') return `<div class="m u"><b>You</b><div>${esc(it.text)}</div></div>`;
        if (it.kind === 'assistant') return `<div class="m a"><b>LiteCode</b><div>${esc(it.text)}</div></div>`;
        if (it.kind === 'subagent') return `<div class="m t"><b>Sub-agent: ${esc(it.title)}</b><div>${esc(it.result)}</div></div>`;
        if (it.kind === 'tools') return `<div class="m t">${(it.calls || []).map(c => '<div>' + esc(c.label || c.name) + '</div>').join('')}</div>`;
        if (it.kind === 'notice' || it.kind === 'error') return `<div class="m t">${esc(it.text)}</div>`;
        return '';
      }).join('\n');
      const title = esc(S.meta.title || store.titleOf(S.history));
      const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;background:#14131b;color:#e8e6f0;font:15px/1.55 system-ui,sans-serif}main{max-width:760px;margin:0 auto;padding:32px 20px}h1{font-size:20px}.m{margin:18px 0}.m b{display:block;font-size:12px;opacity:.6;margin-bottom:4px}.m div{white-space:pre-wrap;word-wrap:break-word}.u div{background:#2a2540;border-radius:12px;padding:10px 14px}.t{opacity:.65;font:13px ui-monospace,monospace}footer{opacity:.5;font-size:12px;margin-top:40px}</style><main><h1>${title}</h1>${rows}<footer>Saved from LiteCode on ${new Date().toISOString().slice(0, 10)}</footer></main>`;
      const name = `litecode-chat-${new Date().toISOString().slice(0, 10)}-${S.chatId.slice(-4)}.html`;
      fs.writeFileSync(path.join(S.root, name), html); return { ok: true, path: name };
    },
    'POST /api/fs': b => { try { return listDirs(b.path || ''); } catch (e) { throw err(400, 'Cannot open that folder: ' + (e.code || e.message)); } },
    'POST /api/root': b => {
      if (S.run) throw err(409, 'Stop the current task first.');
      let r; try { r = fs.realpathSync(path.resolve(String(need(b, 'path')))); if (!fs.statSync(r).isDirectory()) throw 0; } catch { throw err(400, 'That is not a folder.'); }
      S.root = r; S.cp = createCheckpoints(r); S.undo = []; S.redo = []; S.cfg.recent = [r, ...S.cfg.recent.filter(x => x !== r)].slice(0, 8); save();
      emit({ t: 'root', root: S.root, rootName: path.basename(r) || r, cfg: publicCfg(), commands: custom.loadCommands(S.root).map(c => ({ name: c.name, description: c.description, body: c.body })) }); return { ok: true };
    },
    'POST /api/files': b => ({ files: listFiles(b.q) }),
    'POST /api/data': b => {
      const to = path.resolve(String(need(b, 'path'))), cur = cfgMod.home();
      try { if (to !== cur) { fs.mkdirSync(to, { recursive: true }); X.copyTree(cur, to); } cfgMod.setHome(to); S.firstRun = false; if (to !== cur) S.cfg = cfgMod.load(); S.cfg.ext = { skillsOff: [], plugins: {}, ...(S.cfg.ext || {}) }; } catch (e) { throw err(400, e.message); }
      emit({ t: 'cfg', cfg: publicCfg() }); emit({ t: 'chats', chats: chats() });
      return { ok: true, home: cfgMod.home() };
    },
    'POST /api/quit': () => { setTimeout(() => { onQuit(); }, 100); return { ok: true }; },
  };

  /* ------------------------------- HTTP layer ------------------------------- */
  const bearerOf = req => { const m = /^Bearer ([a-f0-9]+)$/.exec(String(req.headers.authorization || '')); return m && m[1]; };
  const cookieOf = req => { const m = /(?:^|;\s*)lc=([a-f0-9]+)/.exec(req.headers.cookie || ''); return m && m[1]; };
  const tokenOk = req => { const t = cookieOf(req) || bearerOf(req) || ''; return t.length === token.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(token)); };
  let srv;
  const hostOk = req => { const h = String(req.headers.host || ''); const p = srv.address().port; return h === `127.0.0.1:${p}` || h === `localhost:${p}`; };
  const quitTimer = { t: null };
  const armQuit = (ms) => { if (!autoQuit) return; clearTimeout(quitTimer.t); quitTimer.t = setTimeout(() => { if (!S.clients.size) onQuit(); }, ms); };

  const remoteHub = remoteLabel ? null : require('./remote').createRemote({
    onEvent: ev => { emit({ t: 'remote', ...ev }); if (ev.state === 'ok') { try { onRemote ? onRemote(ev.url, ev.label, ev.id) : openWindow(ev.url); } catch {} } },
    getProviders: () => { const c = cfgMod.load(); return { providers: c.providers, active: c.active }; } });
  const serverView = s => ({ id: s.id, name: s.name, host: s.host, port: s.port || 22, identity: s.identity || '', folder: s.folder || '~', sendProviders: !!s.sendProviders, ...remoteHub.status(s.id) });
  const preview = require('./preview').createPreview({ getRoot: () => S.root, getPort: () => srv.address().port });
  srv = http.createServer(async (req, res) => {
    try {
      if (preview.isHost(req)) return preview.handle(req, res);   // untrusted previews live on their own origins
      if (!hostOk(req)) { res.writeHead(403); return res.end('Forbidden'); }
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/' && u.searchParams.get('t')) {   // first open: trade the one-time URL token for a cookie
        if (u.searchParams.get('t') !== token) { res.writeHead(403); return res.end('Forbidden'); }
        res.writeHead(302, { 'Set-Cookie': `lc=${token}; Path=/; HttpOnly; SameSite=Strict`, Location: '/' }); return res.end();
      }
      if (req.method === 'GET' && STATIC[u.pathname]) {
        if (u.pathname === '/' && !tokenOk(req)) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('Open LiteCode from the app (this link needs its secret).'); }
        const [file, type] = STATIC[u.pathname];
        const data = fs.readFileSync(path.join(UI_DIR, file));
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src http://*.preview.localhost:*; frame-ancestors 'none'" });
        return res.end(data);
      }
      if (!u.pathname.startsWith('/api/')) { res.writeHead(404); return res.end('Not found'); }
      if (!tokenOk(req)) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"Unauthorized"}'); }
      if (req.method === 'GET' && u.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ t: 'hello', ...snapshot() })}\n\n`);
        S.clients.add(res); clearTimeout(quitTimer.t);
        const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 15000);
        req.on('close', () => { clearInterval(ka); S.clients.delete(res); if (!S.clients.size) armQuit(20000); });
        return;
      }
      if (req.method === 'POST' && u.pathname === '/api/upload') {
        if (req.headers['x-lc'] !== '1') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"error":"Forbidden"}'); }
        const out = await saveUploadStream(u.searchParams.get('name'), req);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify(out));
      }
      const fn = api[req.method + ' ' + u.pathname] || (req.method === 'POST' ? api['GET ' + u.pathname] : null);   // the app asks for read-only data with POST too
      if (!fn) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"Unknown call"}'); }
      let body = {};
      if (req.method === 'POST') {
        if (req.headers['x-lc'] !== '1') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"error":"Forbidden"}'); }
        let raw = ''; for await (const c of req) { raw += c; if (raw.length > 2e6) throw err(413, 'Too large'); }
        try { body = raw ? JSON.parse(raw) : {}; } catch { throw err(400, 'Bad JSON'); }
      }
      const out = await fn(body);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(out === undefined ? { ok: true } : out));
    } catch (e) {
      const code = Number.isInteger(e.code) ? e.code : 500;
      if (code === 500 && process.env.LITECODE_DEBUG) console.error(e);
      try { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: code === 500 ? 'Internal error: ' + e.message : e.message })); } catch {}
    }
  });
  srv.on('upgrade', (req, socket, head) => { if (preview.isHost(req)) preview.upgrade(req, socket, head); else socket.destroy(); });
  return new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', () => {
    const p = srv.address().port; armQuit(60000);
    resolve({ port: p, token, url: `http://127.0.0.1:${p}/?t=${token}`, close: () => { try { remoteHub && remoteHub.closeAll(); } catch {} for (const c of S.clients) try { c.end(); } catch {} srv.close(); }, remote: remoteHub, state: S, snapshot });
  }); });
}

/* --------------------------------- window --------------------------------- */
function findBrowser() {
  const env = process.env, c = [];
  if (process.platform === 'win32') {
    for (const base of [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean)) {
      c.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(base, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
    }
  } else if (process.platform === 'darwin') {
    c.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
  } else {
    for (const n of ['microsoft-edge', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser']) for (const d of (env.PATH || '').split(':')) c.push(path.join(d, n));
  }
  return c.find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { try { return process.platform === 'win32' && fs.statSync(f).isFile(); } catch { return false; } } }) || null;
}
/** Open the UI in its own window. Returns 'app' (chromium app window) or 'browser' (default browser tab). */
function openWindow(url) {
  const exe = process.env.LITECODE_BROWSER || findBrowser();
  if (exe) {
    const profile = path.join(cfgMod.home(), 'app-window');
    try {
      const ch = spawn(exe, [`--app=${url}`, `--user-data-dir=${profile}`, '--window-size=1240,820', '--no-first-run', '--no-default-browser-check', '--disable-features=Translate'], { detached: true, stdio: 'ignore', windowsHide: false });
      ch.on('error', () => {}); ch.unref(); return 'app';
    } catch {}
  }
  try {
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const ch = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }); ch.on('error', () => {}); ch.unref();
  } catch {}
  return 'browser';
}

const lockFile = () => path.join(cfgMod.home(), 'app.json');
/** If LiteCode is already running, ask it to show a window instead of starting a second copy. */
async function reuseRunning() {
  try {
    const j = JSON.parse(fs.readFileSync(lockFile(), 'utf8'));
    const r = await fetch(`http://127.0.0.1:${j.port}/api/ping`, { headers: { Cookie: `lc=${j.token}` }, signal: AbortSignal.timeout(1500) });
    if (r.ok) { openWindow(`http://127.0.0.1:${j.port}/?t=${j.token}`); return true; }
  } catch {}
  return false;
}

function pickRoot(root) {
  const ok = d => { try { return fs.realpathSync(d) && fs.statSync(d).isDirectory(); } catch { return false; } };
  if (root) return root;
  try { const r = (cfgMod.load().recent || [])[0]; if (r && ok(r)) return fs.realpathSync(r); } catch {}
  return process.stdin.isTTY ? process.cwd() : os.homedir();
}

async function runApp({ root, noWindow = false }) {
  if (!noWindow && await reuseRunning()) return null;
  root = pickRoot(root);
  let h;
  const quit = () => { try { fs.unlinkSync(lockFile()); } catch {} try { h && h.close(); } catch {} process.exit(0); };
  h = await startServer({ root, onQuit: quit });
  try { fs.mkdirSync(cfgMod.home(), { recursive: true }); fs.writeFileSync(lockFile(), JSON.stringify({ port: h.port, token: h.token, pid: process.pid }), { mode: 0o600 }); } catch {}
  process.on('exit', () => { try { fs.unlinkSync(lockFile()); } catch {} });
  process.on('SIGINT', quit); process.on('SIGTERM', quit);
  if (!noWindow) h.mode = openWindow(h.url);
  return h;
}

module.exports = { startServer, runApp, openWindow, findBrowser, pickRoot, MASK };
