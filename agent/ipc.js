'use strict';
// Electron main-process wiring. All filesystem/shell access happens here, never in the renderer or the model.
const fs = require('fs');
const path = require('path');
const { createDispatcher } = require('./tools');
const { makeChat } = require('./models');
const { runAgent, buildSystemPrompt } = require('./loop');
const X = require('./extensions');
const { ToolError } = require('./workspace');
const { openServers } = require('./mcp');

module.exports = function registerAgentIpc({ ipcMain, dialog, app, readCfg, patchCfg }) {
  const runs = new Map();     // run id -> AbortController
  const pending = new Map();  // confirm id -> resolver

  const view = () => {
    const a = readCfg().agent || {};
    return { root: a.root || null, mode: a.mode === 'readonly' ? 'readonly' : 'normal', autoApprove: !!a.autoApprove,
      desktop: ['ask', 'auto'].includes(a.desktop) ? a.desktop : 'off', desktopAvailable: process.platform === 'win32' };
  };

  ipcMain.handle('agent:cfg:get', () => view());
  ipcMain.handle('agent:cfg:set', (_, c) => {
    const a = { ...(readCfg().agent || {}) };
    if (c && (c.mode === 'readonly' || c.mode === 'normal')) a.mode = c.mode;
    if (c && typeof c.autoApprove === 'boolean') a.autoApprove = c.autoApprove;
    if (c && ['off', 'ask', 'auto'].includes(c.desktop)) a.desktop = c.desktop;
    patchCfg({ agent: a });
    return view();
  });
  // The workspace root can only be set through the native folder picker (never by the model or page script).
  ipcMain.handle('agent:pick', async () => {
    const r = await dialog.showOpenDialog({ title: 'Choose workspace folder', properties: ['openDirectory'] });
    if (!r.canceled && r.filePaths[0]) patchCfg({ agent: { ...(readCfg().agent || {}), root: r.filePaths[0] } });
    return view();
  });

  /* ---------------- connectors (MCP), skills, plugins ---------------- */
  const skillsDir = () => path.join(app.getPath('userData'), 'skills');
  const pluginsDir = () => path.join(app.getPath('userData'), 'plugins');
  const extState = () => { const e = readCfg().ext || {}; return { mcp: Array.isArray(e.mcp) ? e.mcp : [], skillsOff: e.skillsOff || [], plugins: e.plugins || {} }; };
  const patchExt = fn => { const s = extState(); fn(s); patchCfg({ ext: s }); return s; };
  const strMap = o => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([k, v]) => k && typeof v === 'string').slice(0, 50));
  const cleanServer = c => {
    const name = String(c && c.name || '').trim().slice(0, 40);
    if (!name) throw new Error('Give the connector a name.');
    const http = c.type === 'http';
    const s = { id: String(c.id || Math.random().toString(36).slice(2)), name, type: http ? 'http' : 'stdio', enabled: c.enabled !== false, ask: c.ask !== false };
    if (http) { if (!/^https?:\/\//i.test(String(c.url || ''))) throw new Error('URL must start with http:// or https://'); s.url = String(c.url).trim(); s.headers = strMap(c.headers); }
    else { if (!String(c.command || '').trim()) throw new Error('Enter the command to run.'); s.command = String(c.command).trim(); s.args = (Array.isArray(c.args) ? c.args : []).map(String).slice(0, 50); s.env = strMap(c.env); }
    return s;
  };
  const viewExt = () => {
    const st = extState(), plugins = X.listPlugins(pluginsDir());
    const user = X.scanSkills(skillsDir(), 'user').map(s => ({ ...s, dir: undefined, enabled: !st.skillsOff.includes(s.id) }));
    const fromPlugins = plugins.flatMap(p => p.skills.map(s => ({ ...s, dir: undefined, enabled: !st.skillsOff.includes(s.id) })));
    return { mcp: st.mcp, skills: [...user, ...fromPlugins], plugins: plugins.map(p => ({
      name: p.name, version: p.version, description: p.description, enabled: st.plugins[p.name]?.enabled !== false,
      skills: p.skills.length, servers: p.servers.map(s => ({ name: s.name, what: s.type === 'http' ? s.url : [s.command, ...(s.args || [])].join(' '), allowed: st.plugins[p.name]?.servers?.[s.name] === true })) })) };
  };
  ipcMain.handle('ext', async (_, { op, arg } = {}) => {
    try {
      switch (op) {
        case 'state': return viewExt();
        case 'mcp:save': { const s = cleanServer(arg || {}); patchExt(st => { const i = st.mcp.findIndex(x => x.id === s.id); i < 0 ? st.mcp.push(s) : (st.mcp[i] = s); }); return { ...viewExt(), saved: s.id }; }
        case 'mcp:delete': patchExt(st => { st.mcp = st.mcp.filter(x => x.id !== arg); }); return viewExt();
        case 'mcp:test': {
          const r = await openServers([cleanServer(arg || {})], { timeoutMs: 15000 });
          r.close();
          return r.errors.length ? { ok: false, error: r.errors[0].error } : { ok: true, tools: r.tools.map(t => t.tool) };
        }
        case 'skill:get': { if (!X.NAME_RE.test(String(arg))) throw new Error('Bad name'); const s = X.readSkill(path.join(skillsDir(), arg)); return { name: arg, description: s.description, body: s.body }; }
        case 'skill:save': X.saveSkill(skillsDir(), arg || {}); return viewExt();
        case 'skill:delete': X.deleteSkill(skillsDir(), arg); return viewExt();
        case 'skill:toggle': patchExt(st => { const o = new Set(st.skillsOff); arg.enabled ? o.delete(arg.id) : o.add(arg.id); st.skillsOff = [...o]; }); return viewExt();
        case 'skill:import': {
          const r = await dialog.showOpenDialog({ title: 'Choose a skill folder (contains SKILL.md)', properties: ['openDirectory'] });
          if (r.canceled || !r.filePaths[0]) return viewExt();
          X.importSkillFolder(skillsDir(), r.filePaths[0]); return viewExt();
        }
        case 'plugin:install': {
          const r = await dialog.showOpenDialog({ title: 'Choose a plugin folder', properties: ['openDirectory'] });
          if (r.canceled || !r.filePaths[0]) return viewExt();
          const name = X.installPlugin(pluginsDir(), r.filePaths[0]);
          patchExt(st => { st.plugins[name] = { enabled: true, servers: {} }; });   // its MCP servers stay OFF until you allow each one
          return viewExt();
        }
        case 'plugin:remove': X.removePlugin(pluginsDir(), arg); patchExt(st => { delete st.plugins[arg]; }); return viewExt();
        case 'plugin:toggle': patchExt(st => { st.plugins[arg.name] = { ...(st.plugins[arg.name] || { servers: {} }), enabled: !!arg.enabled }; }); return viewExt();
        case 'plugin:server': patchExt(st => { const p = st.plugins[arg.name] = st.plugins[arg.name] || { enabled: true, servers: {} }; p.servers = { ...(p.servers || {}), [arg.server]: !!arg.allow }; }); return viewExt();
        default: return { error: 'Unknown operation' };
      }
    } catch (err) { return { error: String(err.message || err).slice(0, 400) }; }
  });

  ipcMain.on('agent:stop', (_, id) => runs.get(id)?.abort());
  ipcMain.on('agent:choose', (_, { reqId, choice }) => pending.get(reqId)?.(typeof choice === 'string' ? choice : null));
  ipcMain.on('agent:confirm', (_, { reqId, allow }) => pending.get(reqId)?.(allow === true));

  ipcMain.handle('agent:run', async (e, { id, p, task, history, effort }) => {
    const cfg = view();
    if (!cfg.root) return { error: 'Choose a workspace folder first.' };
    const ac = new AbortController();
    runs.set(id, ac);
    const send = o => { if (!e.sender.isDestroyed()) e.sender.send('agent:evt', { ...o, id }); };

    const logFile = path.join(app.getPath('userData'), 'agent-log.jsonl');
    try { if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, logFile + '.old'); } catch {}
    const log = entry => fs.appendFile(logFile, JSON.stringify(entry) + '\n', () => {});

    const readProjectNotes = root => {   // AGENTS.md at the workspace root (like opencode): conventions for this project
      try {
        const f = path.join(root, 'AGENTS.md');
        if (fs.lstatSync(f).isSymbolicLink() || fs.statSync(f).size > 200000) return '';
        return fs.readFileSync(f, 'utf8').slice(0, 8000).trim();
      } catch { return ''; }
    };
    const confirm = req => new Promise(resolve => {
      const reqId = Math.random().toString(36).slice(2);
      const done = v => { pending.delete(reqId); resolve(v); };
      pending.set(reqId, done);
      ac.signal.addEventListener('abort', () => done(false), { once: true });
      send({ t: 'confirm', reqId, req });
    });

    // ask_user: the model asks the user to pick one option (shown as a choice card in the chat).
    const choose = ({ question, options }) => new Promise(resolve => {
      const reqId = Math.random().toString(36).slice(2);
      const done = v => { pending.delete(reqId); resolve(typeof v === 'string' ? v : null); };
      pending.set(reqId, done);
      ac.signal.addEventListener('abort', () => done(null), { once: true });
      send({ t: 'choose', reqId, question, options });
    });
    const askTool = {
      name: 'ask_user', readOnly: true, auto: true,
      description: 'Ask the user to choose between options when a decision is theirs (a design choice, an ambiguous request). Provide 2-6 short, distinct options; the user can also type their own answer. Returns their choice.',
      parameters: { type: 'object', properties: {
        question: { type: 'string', description: 'The question to show.' },
        options: { type: 'array', items: { type: 'string' }, description: '2-6 short choices.' } }, required: ['question', 'options'] },
      run: async ({ question, options }) => {
        if (typeof question !== 'string' || !question.trim()) throw new ToolError('question is required');
        if (!Array.isArray(options) || options.length < 2 || options.length > 6 || options.some(o => typeof o !== 'string' || !o.trim() || o.length > 200)) throw new ToolError('options must be 2-6 non-empty strings (max 200 chars each)');
        const c = await choose({ question: question.slice(0, 500), options });
        if (c == null) throw new ToolError('The user did not answer.');
        return { ok: true, choice: c.slice(0, 2000) };
      },
    };

    let ext = { tools: [], skills: [], errors: [], mcpServers: [], close() {} };
    try {
      try { ext = await X.buildExtensions({ skillsDir: skillsDir(), pluginsDir: pluginsDir(), state: extState(), mode: cfg.mode, fetchImpl: fetch }); }
      catch (err) { send({ t: 'note', text: 'Extensions could not load: ' + err.message }); }
      for (const er of ext.errors) send({ t: 'note', text: `Connector "${er.server}" is unavailable: ${er.error}` });
      if (ac.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      const d = createDispatcher({ root: cfg.root, mode: cfg.mode, autoApprove: cfg.autoApprove, desktop: cfg.desktop, confirm, log, extraTools: [askTool, ...ext.tools] });
      const out = await runAgent({
        chat: makeChat(p, { effort }),
        system: buildSystemPrompt({ workspaceName: path.basename(d.root), mode: cfg.mode, desktop: cfg.desktop, skills: ext.skills, mcpServers: ext.mcpServers, projectNotes: readProjectNotes(d.root) }),
        task, history: (history || []).filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'),
        dispatch: d.dispatch, tools: d.tools, signal: ac.signal, onEvent: send,
      });
      send({ t: 'done', text: out.text || (out.empty ? '*The model kept thinking without giving an answer or using a tool. Try again, or lower the Thinking level.*' : '') });
    } catch (err) {
      if (err.name === 'AbortError' || ac.signal.aborted) send({ t: 'done', text: '', stopped: true });
      else send({ t: 'error', error: err.message });
    } finally { ext.close(); runs.delete(id); }
    return { ok: true };
  });
};
