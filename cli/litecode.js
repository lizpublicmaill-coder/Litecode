#!/usr/bin/env node
'use strict';
// LiteCode terminal app: the same agent as the desktop app, in your terminal (like opencode). No Electron.
const fs = require('fs');
const path = require('path');
const { createDispatcher } = require('../agent/tools');
const { makeChat } = require('../agent/models');
const { runAgent, buildSystemPrompt } = require('../agent/loop');
const X = require('../agent/extensions');
const { ToolError } = require('../agent/workspace');
const cfgMod = require('./config');
const { ui, md, short, describeCall } = require('./ui');
const { makeIo } = require('./io');
const store = require('./store');
const { createSettings } = require('./settings');

const VERSION = require('../package.json').version;
const EFFORTS = ['auto', 'low', 'medium', 'high', 'max'];
const MODES = { chat: 'Chat (no tools)', agent: 'Agent (reads, edits, runs commands; asks first)', plan: 'Plan (read-only)' };
const COMMANDS = ['/help', '/settings', '/provider', '/model', '/undo', '/tokens', '/export', '/mode', '/effort', '/theme', '/view', '/sidebar', '/auto', '/computer', '/connect', '/mcp', '/skills', '/plugins', '/new', '/chats', '/clear', '/data', '/cwd', '/exit'];

const HELP = `
${ui.bold('Commands')}   (most open a menu when you give no argument)
  /settings            everything in one place: providers, connectors, skills, plugins, appearance, computer control, data folder
  /provider  /model [name]   switch provider / pick a model from the provider's list (or type one)   (Ctrl+P)
  /tokens  /export [file]   token use of this chat · save this chat as a Markdown file in the working folder
  /undo                undo the agent's last file change (repeat for earlier ones; not for shell commands)
  /mode chat|agent|plan      chat = no tools, agent = edits & commands, plan = read-only   (Ctrl+O)
  /effort auto|low|medium|high|max   thinking level   (Ctrl+T)
  /theme <name>        purple green amber blue pink red light mono
  /view simple|full    simple hides thinking and tool lines       /sidebar   show or hide the chat list (Ctrl+B)
  /new  /chats         start a new chat / open or delete a saved chat       /clear   empty this chat
  /auto                toggle auto-approve for edits and commands (dangerous commands still ask)
  /computer off|ask|auto     mouse, keyboard and screenshots (Windows)
  /connect github <token>    quick GitHub connector     /mcp   /skills   /plugins   manage them in /settings
  /data                where LiteCode keeps its files     /cwd   working folder     /exit
${ui.bold('Keys')}  Esc or Ctrl+C stops a running task · wheel or PgUp/PgDn scroll · Tab completes · approvals: y / n / a (always this session)
`;

const historyFile = () => path.join(cfgMod.home(), 'history.txt');
function loadHistory() {
  try { return fs.readFileSync(historyFile(), 'utf8').split('\n').filter(Boolean).map(l => { try { return String(JSON.parse(l)); } catch { return ''; } }).filter(Boolean).slice(-500); } catch { return []; }
}
function saveHistory(line) {
  try {
    fs.mkdirSync(cfgMod.home(), { recursive: true });
    fs.appendFileSync(historyFile(), JSON.stringify(line) + '\n', { mode: 0o600 });
    if (fs.statSync(historyFile()).size > 200000) fs.writeFileSync(historyFile(), fs.readFileSync(historyFile(), 'utf8').split('\n').slice(-300).join('\n'));
  } catch {}
}

const fmtTok = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));

async function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { console.log(`LiteCode ${VERSION} — AI coding agent for your terminal\n\nUsage: litecode [folder] [--tui] [-p "task"] [-y]\n  (no flags) opens the LiteCode app window\n  --tui      terminal version instead of the window\n  folder     workspace to work in (default: last used / current folder)\n  -p "task"  run one task and exit\n  -y         approve file edits and commands automatically (with -p)\n${HELP}`); return; }
  if (args.includes('--version') || args.includes('-v')) { console.log(VERSION); return; }
  const pIdx = args.findIndex(a => a === '-p' || a === '--print');
  const oneShot = pIdx >= 0 ? args[pIdx + 1] : null;
  const yes = args.includes('-y');
  const dirArg = args.find((a, i) => !a.startsWith('-') && !(pIdx >= 0 && i === pIdx + 1) && !['--port', '--label'].includes(args[i - 1]));
  let root;
  try { root = fs.realpathSync(path.resolve(dirArg || process.cwd())); if (!fs.statSync(root).isDirectory()) throw 0; }
  catch { console.error('Not a folder: ' + (dirArg || process.cwd())); process.exitCode = 1; return; }

  // Server side of "build on a server": started by the desktop app over SSH. Reads {token, config?} from stdin,
  // serves on 127.0.0.1 only (the app reaches it through the SSH tunnel) and quits when the SSH session ends.
  if (args.includes('--remote')) {
    const { startServer } = require('./serve');
    const val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
    const first = await new Promise(res => { let b = ''; process.stdin.setEncoding('utf8'); const on = d => { b += d; const i = b.indexOf('\n'); if (i >= 0) { process.stdin.off('data', on); res(b.slice(0, i)); } }; process.stdin.on('data', on); process.stdin.on('end', () => res('')); });
    let init = {}; try { init = JSON.parse(first); } catch {}
    if (!/^[a-f0-9]{32,}$/.test(String(init.token || ''))) { console.error('Missing token'); process.exit(2); }
    if (init.config && typeof init.config === 'object' && !(cfgMod.load().providers || []).length) { const c = cfgMod.load(); if (Array.isArray(init.config.providers)) { c.providers = init.config.providers; c.active = Number(init.config.active) || 0; cfgMod.save(c); } }
    const port = parseInt(val('--port'), 10) || 0;
    const h = await startServer({ root, token: init.token, port, autoQuit: false, remoteLabel: val('--label') || '', onQuit: () => process.exit(0) });
    process.stdin.on('end', () => process.exit(0)); process.stdin.on('close', () => process.exit(0)); process.stdin.resume();
    process.on('SIGTERM', () => process.exit(0)); process.on('SIGHUP', () => process.exit(0));
    console.log('LITECODE_READY ' + h.port);
    return;
  }

  // Headless: the same agent and API with no window, for scripts, other tools or a remote machine. 127.0.0.1 only.
  // Call it with `Authorization: Bearer <token>` (or the cookie) and, for POSTs, the header `x-lc: 1`.
  if (args.includes('--serve')) {
    const { startServer } = require('./serve');
    const pi = args.indexOf('--port'), port = pi >= 0 ? parseInt(args[pi + 1], 10) || 0 : 0;
    const token = /^[a-f0-9]{32,}$/.test(process.env.LITECODE_TOKEN || '') ? process.env.LITECODE_TOKEN : undefined;
    const h = await startServer({ root, port, token, autoQuit: false, onQuit: () => process.exit(0) });
    console.log(`LiteCode is serving on http://127.0.0.1:${h.port}\nToken: ${h.token}\nOpen in a browser: ${h.url}`);
    return;
  }

  // Default: the app window. --tui (or --plain, or -p) keeps everything in the terminal.
  if (!oneShot && !args.includes('--tui') && !args.includes('--plain')) {
    const { runApp } = require('./serve');
    const h = await runApp({ root: dirArg ? root : null, noWindow: args.includes('--no-window') });
    if (h && (args.includes('--no-window') || process.env.LITECODE_PRINT_URL)) console.log('LiteCode is running. Open: ' + h.url);
    return;
  }

  let cfg = cfgMod.defaults();
  let history = [], chatId = store.newId(), sbCache = [];
  const tokens = { in: 0, out: 0 };   // this chat
  const undoStack = [];     // snapshots of files the agent changed (newest last)
  let session = { autoApprove: false };
  let run = null;               // { ac } while a task is running
  let idleCtrlC = 0;

  /* ------------------------------ input/output ------------------------------ */
  const io = makeIo({ commands: COMMANDS, plain: args.includes('--plain') || !!oneShot, sidebarOpen: true, sidebar: () => sbCache, history: loadHistory(), onHistory: saveHistory, header: () => {
    const p = cfgMod.activeProvider(cfg);
    return `${p ? p.name + ' · ' + p.model : 'no provider'} · ${cfg.mode}${tokens.in + tokens.out ? ' · ↑' + fmtTok(tokens.in) + ' ↓' + fmtTok(tokens.out) : ''}${session.autoApprove ? ' · auto-approve' : ''} · ${path.basename(root) || root}`;
  } });
  const readLine = p => io.readLine(p);
  io.onInterrupt = kind => {
    if (run) { run.ac.abort(); io.cancelPrompt(); return; }
    if (kind === 'esc') return;
    if (++idleCtrlC >= 2) { io.close(); process.exit(0); }
    io.print(ui.dim('(press Ctrl+C again to quit)'));
  };
  const out = (...a) => io.print(a.join(' '));
  const note = s => io.print(ui.dim(s));
  const saveCfg = () => cfgMod.save(cfg);
  const refreshSidebar = () => {
    const rows = store.list().slice(0, 40);
    sbCache = [ui.bold(' Chats'), ui.dim(' /new for a fresh one'), '', ...rows.map(c => (c.id === chatId ? ui.purple(' ● ') : '   ') + c.title), ...(history.length && !rows.some(c => c.id === chatId) ? [ui.purple(' ● ') + store.titleOf(history)] : []), '', ui.dim(' Ctrl+B hides this')];
    io.setHeader();
  };
  const persist = () => { try { store.save({ id: chatId, title: store.titleOf(history), history }); } catch {} refreshSidebar(); };
  const settings = createSettings({ io, cfg: () => cfg, save: saveCfg, session, addProvider: () => addProvider(), applyTheme: () => ui.setTheme(cfg.theme), refresh: () => io.setHeader() });
  io.onHotkey = name => { if (run) return; (name === 'mode' ? settings.pickMode() : name === 'provider' ? settings.pickProvider() : settings.pickEffort()).catch(() => {}); };

  /* ----------------------------- providers ----------------------------- */
  async function addProvider() {
    out('\nChoose a provider:');
    const keys = Object.keys(cfgMod.PRESETS);
    keys.forEach((k, i) => out(`  ${i + 1}. ${cfgMod.PRESETS[k].name}`));
    const n = parseInt(await readLine('number > '), 10);
    const key = keys[n - 1]; if (!key) { out('Cancelled.'); return false; }
    const p = { ...cfgMod.PRESETS[key] };
    if (key === 'custom' || key === 'ollama') { const u = (await readLine(`Base URL [${p.baseUrl || 'https://…/v1'}] > `) || '').trim(); if (u) p.baseUrl = u; }
    if (!p.baseUrl) { out('A base URL is required.'); return false; }
    if (key !== 'ollama') {
      const envName = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', openrouter: 'OPENROUTER_API_KEY', groq: 'GROQ_API_KEY' }[key];
      const k = (await readLine(`API key${envName ? ` (or leave empty to use $${envName})` : ''} > `) || '').trim();
      if (k) p.apiKey = k;
    }
    const m = (await readLine(`Model [${p.model || 'required'}] > `) || '').trim(); if (m) p.model = m;
    if (!p.model) { out('A model name is required.'); return false; }
    cfg.providers.push(p); cfg.active = cfg.providers.length - 1; cfgMod.save(cfg);
    out(ui.green('Saved. ') + ui.dim(`Stored in ${cfgMod.file()}`));
    return true;
  }

  /* ----------------------------- approvals ----------------------------- */
  const confirm = async req => {
    if (oneShot) return yes && !req.danger;
    if (session.autoApprove && !req.danger) return true;
    out('\n' + (req.danger ? ui.red('⚠ ' + req.summary) : ui.yellow('? ' + req.summary)));
    if (req.detail) {
      const L = String(req.detail).split('\n'), diff = L[0].startsWith('@@');
      const col = l => (diff ? (l.startsWith('+') ? ui.green(l) : l.startsWith('-') ? ui.red(l) : l.startsWith('@@') ? ui.purple(l) : ui.dim(l)) : l);
      out(L.slice(0, 70).map(l => ui.dim('  │ ') + col(l)).join('\n') + (L.length > 70 ? '\n' + ui.dim('  │ …') : ''));
    }
    for (;;) {
      const a = ((await readLine(ui.yellow(req.danger ? 'Approve? [y/N] ' : 'Approve? [y]es / [n]o / [a]lways > '))) || '').trim().toLowerCase();
      if (a === 'y' || a === 'yes') return true;
      if (a === 'a' && !req.danger) { session.autoApprove = true; note('Auto-approve on for this session.'); return true; }
      if (a === '' || a === 'n' || a === 'no') return false;
    }
  };
  const choose = async ({ question, options }) => {
    if (oneShot) return null;
    out('\n' + ui.purple('? ') + ui.bold(question));
    options.forEach((o, i) => out(`  ${ui.purple(i + 1 + '.')} ${o}`));
    const a = ((await readLine(ui.dim('number, or type your own answer > '))) || '').trim();
    if (!a) return null;
    const n = /^\d+$/.test(a) ? parseInt(a, 10) : 0;
    return n >= 1 && n <= options.length ? options[n - 1] : a;
  };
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

  /* ------------------------------ one task ------------------------------ */
  const readNotes = () => { try { const f = path.join(root, 'AGENTS.md'); if (fs.lstatSync(f).isSymbolicLink() || fs.statSync(f).size > 200000) return ''; return fs.readFileSync(f, 'utf8').slice(0, 8000).trim(); } catch { return ''; } };
  const logFile = path.join(cfgMod.home(), 'agent-log.jsonl');
  const log = e => { try { fs.mkdirSync(cfgMod.home(), { recursive: true }); fs.appendFile(logFile, JSON.stringify(e) + '\n', () => {}); } catch {} };

  async function runTask(task) {
    const provider = cfgMod.activeProvider(cfg);
    if (!provider) { out('No provider yet. Use /provider add.'); return; }
    if (!provider.apiKey && provider.baseUrl && !/localhost|127\.0\.0\.1/.test(provider.baseUrl)) { out(ui.red(`No API key for ${provider.name}. Set one with /provider add, or the matching environment variable.`)); return; }
    const ac = new AbortController(); run = { ac };
    let sp = false;
    const start = l => { if (!sp) { sp = true; io.busy(l || 'thinking…'); } };
    const stop = () => { if (sp) { sp = false; io.busy(null); } };
    const say = text => { stop(); out('\n' + ui.bold('< ') + md(text).split('\n').join('\n  ')); };
    let ext = { tools: [], skills: [], errors: [], mcpServers: [], close() {} };
    try {
      start();
      const chat = makeChat(provider, { effort: cfg.effort });
      if (cfg.mode === 'chat') {
        const sys = 'You are a helpful assistant in a terminal. Answer clearly and concisely.';
        const r = await chat([{ role: 'system', content: sys }, ...history, { role: 'user', content: task }], [], ac.signal);
        if (r.usage) { tokens.in += r.usage.in; tokens.out += r.usage.out; io.setHeader(); }
        if (r.thinking) { stop(); out(ui.dim(ui.ital(short(r.thinking, 600)))); }
        say(r.text || '(no reply)');
        history.push({ role: 'user', content: task }, { role: 'assistant', content: r.text || '' }); persist();
        return;
      }
      const mode = cfg.mode === 'plan' ? 'readonly' : 'normal';
      try { ext = await X.buildExtensions({ skillsDir: path.join(cfgMod.home(), 'skills'), pluginsDir: path.join(cfgMod.home(), 'plugins'), state: { mcp: cfg.mcp, skillsOff: cfg.ext.skillsOff, plugins: cfg.ext.plugins }, mode, fetchImpl: fetch }); }
      catch (e) { stop(); note('Extensions could not load: ' + e.message); }
      for (const er of ext.errors) { stop(); out(ui.yellow(`Connector "${er.server}" is unavailable: `) + er.error); }
      const d = createDispatcher({ root, mode, autoApprove: session.autoApprove, desktop: cfg.desktop, onChange: ch => { undoStack.push({ ...ch, at: Date.now() }); if (undoStack.length > 100) undoStack.shift(); }, confirm: async r => { stop(); const v = await confirm(r); start(); return v; }, log, extraTools: [askTool, ...ext.tools] });
      const o = await runAgent({
        chat, system: buildSystemPrompt({ workspaceName: path.basename(root), mode, desktop: cfg.desktop, skills: ext.skills, mcpServers: ext.mcpServers, projectNotes: readNotes() }),
        task, history, dispatch: d.dispatch, tools: d.tools, signal: ac.signal,
        onEvent: ev => {
          if (ev.t === 'usage') { tokens.in += ev.in; tokens.out += ev.out; io.setHeader(); return; }
          if (cfg.view === 'simple' && (ev.t === 'thinking' || ev.t === 'call' || ev.t === 'result')) return;
          if (ev.t === 'thinking') { stop(); out(ui.dim(ui.ital(short(ev.text, 600)))); start(); }
          else if (ev.t === 'note') { say(ev.text); start(); }
          else if (ev.t === 'call') { stop(); io.write(ui.dim('● ' + describeCall(ev.name, ev.args))); start('working…'); }
          else if (ev.t === 'result') { stop(); out(ev.ok ? ' ' + ui.green('✓') : ' ' + ui.red('✗ ' + short(ev.error || 'failed', 140))); start(); }
        },
      });
      if (o.text) say(o.text);
      else if (o.empty) { stop(); out(ui.yellow('\nThe model kept thinking without answering. Try again, or lower /effort.')); }
      history.push({ role: 'user', content: task }, { role: 'assistant', content: o.text || '' }); persist();
    } catch (e) {
      stop();
      if (e.name === 'AbortError' || ac.signal.aborted) out(ui.dim('\nStopped.'));
      else out('\n' + ui.red('Error: ') + e.message);
    } finally { stop(); ext.close(); run = null; }
  }

  /* ----------------------------- slash commands ----------------------------- */
  async function command(line) {
    const [cmd, ...rest] = line.trim().split(/\s+/); const arg = rest.join(' ');
    switch (cmd) {
      case '/help': out(HELP); break;
      case '/exit': case '/quit': io.close(); process.exit(0); break;
      case '/clear': history = []; tokens.in = tokens.out = 0; persist(); note('Conversation cleared.'); break;
      case '/new': history = []; tokens.in = tokens.out = 0; chatId = store.newId(); io.clear(); refreshSidebar(); note('New chat.'); break;
      case '/chats': {
        const list = store.list();
        if (!list.length) { out('No saved chats yet.'); break; }
        const i = await io.menu('Saved chats', list.map(c => `${c.id === chatId ? '● ' : '  '}${c.title} ${ui.dim(new Date(c.updated).toLocaleString())}`));
        if (i < 0) break;
        const j = await io.menu(list[i].title, ['Open', 'Delete']);
        if (j === 0) { const c = store.load(list[i].id); if (c) { history = c.history; chatId = c.id; io.clear(); for (const m of history) out(m.role === 'user' ? '\n' + ui.purple(ui.bold('> ')) + m.content : '\n' + ui.bold('< ') + md(m.content).split('\n').join('\n  ')); refreshSidebar(); } }
        else if (j === 1) { store.remove(list[i].id); if (list[i].id === chatId) { history = []; chatId = store.newId(); } refreshSidebar(); }
        break;
      }
      case '/tokens': out(`This chat: ${tokens.in.toLocaleString()} tokens sent, ${tokens.out.toLocaleString()} received (as reported by the provider). Each message re-sends the history, so long chats cost more per message: /new or /clear starts fresh.`); break;
      case '/export': {
        if (!history.length) { out('Nothing to export yet.'); break; }
        const name = arg || `litecode-chat-${new Date().toISOString().slice(0, 10)}.md`;
        try {
          const f = path.resolve(root, name);
          if (path.relative(root, f).startsWith('..') || path.isAbsolute(path.relative(root, f))) { out('Export into the working folder only (give a relative name).'); break; }
          const md2 = `# ${store.titleOf(history)}\n\n` + history.map(m => (m.role === 'user' ? '## You\n\n' : '## LiteCode\n\n') + m.content).join('\n\n') + '\n';
          fs.writeFileSync(f, md2); out(ui.green('Saved ') + path.relative(root, f));
        } catch (e) { out(ui.red('Could not export: ') + e.message); }
        break;
      }
      case '/settings': await settings.open(); break;
      case '/theme':
        if (arg && ui.setTheme(arg)) { cfg.theme = arg; saveCfg(); out(ui.purple('Theme: ' + arg)); }
        else if (arg) out('Themes: ' + Object.keys(ui.THEMES).join(', '));
        else await settings.pickTheme();
        break;
      case '/view':
        if (arg === 'simple' || arg === 'full') { cfg.view = arg; saveCfg(); } else if (arg) { out('Use: simple or full'); break; }
        out('View: ' + cfg.view); break;
      case '/sidebar': io.toggleSidebar(); cfg.sidebar = !cfg.sidebar; saveCfg(); break;
      case '/computer':
        if (['off', 'ask', 'auto'].includes(arg)) { cfg.desktop = arg; saveCfg(); out('Computer control: ' + arg + (process.platform === 'win32' ? '' : ' (only works on Windows)')); }
        else if (arg) out('Use: off, ask or auto'); else await settings.computer();
        break;
      case '/data': await settings.dataFolder(); break;
      case '/plugins': await settings.plugins(); break;
      case '/cwd': out(root); break;
      case '/provider': {
        if (!arg) { await settings.pickProvider(); break; }
        if (arg === 'add') { await addProvider(); break; }
        if (rest[0] === 'remove' && cfg.providers[+rest[1] - 1]) { cfg.providers.splice(+rest[1] - 1, 1); cfg.active = 0; cfgMod.save(cfg); note('Removed.'); break; }
        if (/^\d+$/.test(arg) && cfg.providers[+arg - 1]) { cfg.active = +arg - 1; cfgMod.save(cfg); }
        cfg.providers.forEach((p, i) => out(`${i === cfg.active ? ui.purple('●') : ' '} ${i + 1}. ${p.name} ${ui.dim(p.model)}`));
        if (!cfg.providers.length) out('No providers. Use /provider add.');
        break;
      }
      case '/model': {
        const p = cfg.providers[cfg.active]; if (!p) { out('Add a provider first (/provider add).'); break; }
        if (arg) p.model = arg; else { const m = await settings.pickModel(p); if (m) p.model = m; }
        saveCfg(); io.setHeader(); out(`${p.name}: ${p.model}`); break;
      }
      case '/undo': {
        const u = undoStack.pop();
        if (!u) { out('Nothing to undo (only file changes made by the agent in this session can be undone; commands it ran cannot).'); break; }
        try {
          if (u.before === null) { fs.unlinkSync(u.abs); out(ui.green('Removed ') + u.path + ui.dim(' (it was created by the agent)')); }
          else { fs.writeFileSync(u.abs, u.before); out(ui.green('Restored ') + u.path); }
        } catch (e) { out(ui.red('Could not undo: ') + e.message); }
        if (undoStack.length) note(`${undoStack.length} more change${undoStack.length > 1 ? 's' : ''} can be undone (/undo again).`);
        break;
      }
      case '/mode':
        if (MODES[arg]) { cfg.mode = arg; cfgMod.save(cfg); }
        else if (arg) { out('Use: chat, agent or plan'); break; }
        else { await settings.pickMode(); break; }
        out(`Mode: ${MODES[cfg.mode]}`); break;
      case '/effort':
        if (EFFORTS.includes(arg)) { cfg.effort = arg; cfgMod.save(cfg); }
        else if (arg) { out('Use: ' + EFFORTS.join(', ')); break; }
        else { await settings.pickEffort(); break; }
        out('Thinking: ' + cfg.effort); break;
      case '/auto': session.autoApprove = !session.autoApprove; out('Auto-approve ' + (session.autoApprove ? 'ON (dangerous commands still ask)' : 'off')); break;
      case '/connect': {
        if (rest[0] === 'github' && rest[1]) {
          cfg.mcp = cfg.mcp.filter(s => s.name !== 'GitHub'); cfg.mcp.push(cfgMod.GITHUB(rest[1])); cfgMod.save(cfg);
          out('GitHub connector saved. It connects when you next ask something in agent mode.');
        } else out('Usage: /connect github <token>   (token from github.com/settings/tokens)');
        break;
      }
      case '/mcp': await settings.connectors(); break;
      case '/skills': await settings.skills(); break;
      default: out(`Unknown command ${cmd}. Type /help.`);
    }
  }

  /* -------------------------------- start -------------------------------- */
  if (!oneShot) {
    out('\n' + ui.purple(ui.bold('<> LiteCode')) + ui.dim(`  v${VERSION}`));
    out(ui.dim(`folder: ${root}`));
    if (cfgMod.needsDataFolder()) {
      out('\nWhere should LiteCode keep its data (settings, saved chats, skills, plugins)?');
      const def = cfgMod.DEFAULT_HOME();
      const a = ((await readLine(`Folder [${def}] > `)) || '').trim();
      try { cfgMod.setHome(a || def); out(ui.green('Data folder: ') + cfgMod.home()); } catch (e) { out(ui.red('Could not use that folder: ') + e.message); cfgMod.setHome(def); }
    }
  }
  cfg = cfgMod.load();
  ui.setTheme(cfg.theme); if (!cfg.sidebar) io.toggleSidebar();
  if (cfg.view !== 'simple' && cfg.view !== 'full') cfg.view = 'full';
  cfg.ext = { skillsOff: [], plugins: {}, ...(cfg.ext || {}) };
  refreshSidebar();
  if (!cfgMod.activeProvider(cfg)) {
    if (oneShot) { console.error('No provider configured. Run litecode once interactively to set one up.'); process.exitCode = 1; io.close(); return; }
    out('\nWelcome! Let\'s connect an AI provider first.');
    if (!(await addProvider())) out('You can do this later with /provider add.');
  }
  if (oneShot) { await runTask(oneShot); io.close(); return; }
  const p0 = cfgMod.activeProvider(cfg);
  out(ui.dim(`${p0 ? p0.name + ' · ' + p0.model : 'no provider'} · mode: ${cfg.mode} · /help for commands\n`));
  for (;;) {
    idleCtrlC = 0;
    const line = await readLine(ui.purple(ui.bold('> ')));
    if (line === null) break;
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('/')) await command(t); else await runTask(t);
    out('');
  }
  io.close();
}

main(process.argv).catch(e => { console.error('Fatal: ' + (e && e.stack || e)); process.exit(1); });
