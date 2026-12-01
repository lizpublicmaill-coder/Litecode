'use strict';
// Settings screens (menus) for the terminal app: providers, connectors, skills, plugins, appearance, computer control, data folder.
const fs = require('fs');
const path = require('path');
const { ui } = require('./ui');
const cfgMod = require('./config');
const X = require('../agent/extensions');
const { openServers } = require('../agent/mcp');
const { makeChat, listModels } = require('../agent/models');

const EFFORTS = ['auto', 'low', 'medium', 'high', 'max'];
const MODES = [['agent', 'Agent: reads, edits files, runs commands (asks first)'], ['plan', 'Plan: read-only'], ['chat', 'Chat: no tools']];
const on = b => (b ? ui.green('on ') : ui.dim('off'));

function createSettings({ io, cfg, save, addProvider, applyTheme, session, refresh }) {
  const C = () => cfg();
  const say = s => io.print(s);
  const ask = async (label, secret) => ((await io.readLine(label + ' > ', { secret })) || '').trim();
  const skillsDir = () => path.join(cfgMod.home(), 'skills');
  const pluginsDir = () => path.join(cfgMod.home(), 'plugins');
  const done = () => { save(); refresh(); };

  async function pickMode() {
    const i = await io.menu('Mode', MODES.map(([k, d]) => (k === C().mode ? '● ' : '  ') + d), MODES.findIndex(([k]) => k === C().mode));
    if (i >= 0) { C().mode = MODES[i][0]; done(); say(ui.dim('Mode: ' + C().mode)); }
  }
  async function pickEffort() {
    const i = await io.menu('Thinking level', EFFORTS.map(e => (e === C().effort ? '● ' : '  ') + e), EFFORTS.indexOf(C().effort));
    if (i >= 0) { C().effort = EFFORTS[i]; done(); say(ui.dim('Thinking: ' + C().effort)); }
  }
  async function pickProvider() {
    const c = C();
    const items = c.providers.map((p, i) => `${i === c.active ? '● ' : '  '}${p.name} ${ui.dim(p.model)}`).concat(['＋ Add provider…']);
    const i = await io.menu('Provider', items, c.active);
    if (i < 0) return;
    if (i === c.providers.length) { await addProvider(); done(); return; }
    c.active = i; done(); say(ui.dim(`Provider: ${c.providers[i].name} · ${c.providers[i].model}`));
  }
  const keyFor = p => p.apiKey || process.env[({ OpenAI: 'OPENAI_API_KEY', Anthropic: 'ANTHROPIC_API_KEY', Gemini: 'GEMINI_API_KEY', OpenRouter: 'OPENROUTER_API_KEY', Groq: 'GROQ_API_KEY' })[p.name]];
  /** Choose a model from what the provider offers (or type a name). Returns the new model id or null. */
  async function pickModel(p) {
    let ids = [];
    say(ui.dim('Asking ' + p.name + ' for its models…'));
    try { ids = await listModels({ ...p, apiKey: keyFor(p) }, { signal: AbortSignal.timeout(20000) }); }
    catch (e) { say(ui.yellow('Could not load the list: ') + e.message); }
    const items = ids.map(m => (m === p.model ? '● ' : '  ') + m).concat(['✎ Type a model name…']);
    const i = await io.menu(`Model for ${p.name} (current: ${p.model})`, items, Math.max(0, ids.indexOf(p.model)));
    if (i < 0) return null;
    if (i === ids.length) { const v = await ask('Model name'); return v || null; }
    return ids[i];
  }
  async function pickTheme() {
    const names = Object.keys(ui.THEMES), cur = ui.themeName();
    const i = await io.menu('Theme', names.map(n => { const prev = (() => { const t = ui.themeName(); ui.setTheme(n); const s = ui.purple('█████ ' + n); ui.setTheme(t); return s; })(); return (n === cur ? '● ' : '  ') + prev; }), names.indexOf(cur));
    if (i >= 0) { C().theme = names[i]; applyTheme(); done(); }
  }

  async function providers() {
    for (;;) {
      const c = C();
      const items = c.providers.map((p, i) => `${i === c.active ? '● ' : '  '}${p.name} ${ui.dim(p.model + ' · ' + p.baseUrl)}`).concat(['＋ Add provider…']);
      const i = await io.menu('Providers', items);
      if (i < 0) return;
      if (i === c.providers.length) { await addProvider(); done(); continue; }
      const p = c.providers[i];
      const j = await io.menu(`${p.name} (${p.model})`, ['Use this provider', 'Change model', 'Change API key', 'Change base URL', 'Test connection', 'Remove']);
      if (j === 0) { c.active = i; say(ui.dim('Using ' + p.name)); }
      else if (j === 1) { const v = await pickModel(p); if (v) p.model = v; }
      else if (j === 2) { const v = await ask('API key', true); if (v) p.apiKey = v; }
      else if (j === 3) { const v = await ask(`Base URL [${p.baseUrl}]`); if (v) p.baseUrl = v; }
      else if (j === 4) {
        say(ui.dim('Testing…'));
        try { const r = await makeChat({ ...p, apiKey: p.apiKey || process.env[({ OpenAI: 'OPENAI_API_KEY', Anthropic: 'ANTHROPIC_API_KEY', Gemini: 'GEMINI_API_KEY' })[p.name]] }, { effort: 'auto' })([{ role: 'user', content: 'Reply with the single word: ok' }], [], AbortSignal.timeout(30000)); say(ui.green('✓ Works. ') + ui.dim((r.text || '').slice(0, 60))); }
        catch (e) { say(ui.red('✗ ') + e.message); }
      } else if (j === 5) { c.providers.splice(i, 1); c.active = 0; }
      done();
    }
  }

  async function testServer(s) {
    say(ui.dim(`Connecting to ${s.name}… (up to 60 s)`));
    const r = await openServers([s], { timeoutMs: 60000 });
    r.close();
    if (r.errors.length) say(ui.red('✗ ') + r.errors[0].error);
    else say(ui.green(`✓ Connected. ${r.tools.length} tools: `) + ui.dim(r.tools.slice(0, 8).map(t => t.tool).join(', ') + (r.tools.length > 8 ? ', …' : '')));
  }
  const setPath = (o, p, v) => { const k = p.split('.'); let t = o; while (k.length > 1) t = t[k.shift()]; t[k[0]] = v; };

  async function connectors() {
    for (;;) {
      const c = C();
      const items = c.mcp.map(s => `${s.name} ${ui.dim(`[${s.enabled === false ? 'off' : 'on'}] [${s.ask === false ? 'auto' : 'ask'}] ${s.type === 'http' ? s.url : s.command}`)}`).concat(['＋ Add connector…']);
      const i = await io.menu('Connectors (MCP servers)', items);
      if (i < 0) return;
      if (i === c.mcp.length) {
        const names = Object.keys(cfgMod.CONNECTOR_PRESETS).concat(['Custom…']);
        const k = await io.menu('Add a connector', names);
        if (k < 0) continue;
        let s;
        if (k < names.length - 1) {
          const pr = JSON.parse(JSON.stringify(cfgMod.CONNECTOR_PRESETS[names[k]])), { hint, secret } = pr; delete pr.hint; delete pr.secret;
          say(ui.dim(hint));
          const tok = await ask('Token (hidden)', true); if (!tok) continue;
          const cur = secret.split('.').reduce((o, key) => o[key], pr);
          setPath(pr, secret, cur.replace('TOKEN', tok));
          s = { ...pr, ask: true, enabled: true };
        } else {
          const name = await ask('Name'); if (!name) continue;
          const t = await io.menu('Type', ['Remote URL (http)', 'Local command (stdio)']); if (t < 0) continue;
          if (t === 0) { const url = await ask('URL'); if (!url) continue; const tok = await ask('Bearer token (optional)', true); s = { name, type: 'http', url, headers: tok ? { Authorization: 'Bearer ' + tok } : {}, ask: true, enabled: true }; }
          else { const cmd = await ask('Command line (e.g. npx -y some-mcp-server)'); if (!cmd) continue; const [command, ...args] = cmd.split(/\s+/); s = { name, type: 'stdio', command, args, env: {}, ask: true, enabled: true }; }
        }
        c.mcp = c.mcp.filter(x => x.name !== s.name); c.mcp.push(s); done();
        await testServer(s);
        continue;
      }
      const s = c.mcp[i];
      const j = await io.menu(s.name, [s.enabled === false ? 'Enable' : 'Disable', s.ask === false ? 'Ask for approval on each call' : 'Auto-approve its calls', 'Test connection', 'Remove']);
      if (j === 0) s.enabled = s.enabled === false;
      else if (j === 1) s.ask = s.ask === false;
      else if (j === 2) await testServer(s);
      else if (j === 3) c.mcp.splice(i, 1);
      done();
    }
  }

  async function skills() {
    for (;;) {
      const c = C(), list = X.scanSkills(skillsDir(), 'user'), off = new Set(c.ext.skillsOff);
      const items = list.map(s => `${on(!off.has(s.id))} ${s.name} ${ui.dim(s.description.slice(0, 50))}`).concat(['＋ Add from a folder…', '＋ Create a new skill…']);
      const i = await io.menu(`Skills (${skillsDir()})`, items);
      if (i < 0) return;
      try {
        if (i === list.length) { const p = await ask('Folder containing SKILL.md'); if (p) say(ui.green('Installed ') + X.importSkillFolder(skillsDir(), path.resolve(p))); }
        else if (i === list.length + 1) {
          const name = await ask('Name (lowercase, - or _)'), description = await ask('When should the model use it? (one line)'), body = await ask('Instructions');
          if (name) say(ui.green('Saved ') + X.saveSkill(skillsDir(), { name, description, body }));
        } else {
          const s = list[i], j = await io.menu(s.name, [off.has(s.id) ? 'Enable' : 'Disable', 'Delete']);
          if (j === 0) { const a = new Set(c.ext.skillsOff); a.has(s.id) ? a.delete(s.id) : a.add(s.id); c.ext.skillsOff = [...a]; }
          else if (j === 1) { X.deleteSkill(skillsDir(), s.name); c.ext.skillsOff = c.ext.skillsOff.filter(x => x !== s.id); }
        }
      } catch (e) { say(ui.red('✗ ') + e.message); }
      done();
    }
  }

  async function plugins() {
    for (;;) {
      const c = C(), list = X.listPlugins(pluginsDir());
      const items = list.map(p => `${on(c.ext.plugins[p.name]?.enabled !== false)} ${p.name} ${ui.dim(`${p.skills.length} skills, ${p.servers.length} connectors ${p.description.slice(0, 40)}`)}`).concat(['＋ Install from a folder…']);
      const i = await io.menu(`Plugins (${pluginsDir()})`, items);
      if (i < 0) return;
      try {
        if (i === list.length) { const p = await ask('Plugin folder'); if (p) say(ui.green('Installed ') + X.installPlugin(pluginsDir(), path.resolve(p))); }
        else {
          const p = list[i], st = c.ext.plugins[p.name] = c.ext.plugins[p.name] || {}; st.servers = st.servers || {};
          const rows = [st.enabled === false ? 'Enable plugin' : 'Disable plugin', ...p.servers.map(s => `${on(st.servers[s.name] === true)} connector: ${s.name} ${ui.dim('(starts a program: enable only if you trust it)')}`), 'Remove plugin'];
          const j = await io.menu(p.name, rows);
          if (j === 0) st.enabled = st.enabled === false;
          else if (j > 0 && j <= p.servers.length) { const n = p.servers[j - 1].name; st.servers[n] = st.servers[n] !== true; }
          else if (j === rows.length - 1) { X.removePlugin(pluginsDir(), p.name); delete c.ext.plugins[p.name]; }
        }
      } catch (e) { say(ui.red('✗ ') + e.message); }
      done();
    }
  }

  async function computer() {
    if (process.platform !== 'win32') say(ui.yellow('Computer control only works on Windows; the setting is saved but has no effect here.'));
    const opts = [['off', 'Off'], ['ask', 'Ask before each action'], ['auto', 'Automatic (no questions; dangerous)']];
    const i = await io.menu('Computer control (mouse, keyboard, screenshots, apps)', opts.map(([k, d]) => (k === C().desktop ? '● ' : '  ') + d), opts.findIndex(([k]) => k === C().desktop));
    if (i >= 0) { C().desktop = opts[i][0]; done(); }
  }

  async function dataFolder() {
    const cur = cfgMod.home();
    say(`Data folder: ${cur}`);
    const i = await io.menu('Data folder', ['Keep it', 'Move to another folder…']);
    if (i !== 1) return;
    const to = await ask('New folder path'); if (!to) return;
    try {
      const dst = path.resolve(to);
      if (dst !== cur) { fs.mkdirSync(dst, { recursive: true }); X.copyTree(cur, dst); cfgMod.setHome(dst); say(ui.green('Moved. ') + ui.dim('The old folder is still there; delete it when you are happy.')); }
    } catch (e) { say(ui.red('✗ ') + e.message); }
  }

  async function open() {
    for (;;) {
      const c = C();
      const i = await io.menu('Settings', [
        `General ${ui.dim(`mode ${c.mode} · thinking ${c.effort} · auto-approve ${session.autoApprove ? 'on' : 'off'}`)}`,
        `Providers ${ui.dim(c.providers.length + '')}`, `Connectors ${ui.dim(c.mcp.length + '')}`, 'Skills', 'Plugins',
        `Appearance ${ui.dim(`theme ${c.theme} · view ${c.view} · sidebar ${c.sidebar ? 'on' : 'off'}`)}`,
        `Computer control ${ui.dim(c.desktop)}`, `Data folder ${ui.dim(cfgMod.home())}`]);
      if (i < 0) return;
      if (i === 0) {
        const j = await io.menu('General', ['Mode…', 'Thinking level…', `Auto-approve edits & commands: ${session.autoApprove ? 'ON' : 'off'} (toggle)`]);
        if (j === 0) await pickMode(); else if (j === 1) await pickEffort(); else if (j === 2) { session.autoApprove = !session.autoApprove; refresh(); }
      } else if (i === 1) await providers();
      else if (i === 2) await connectors();
      else if (i === 3) await skills();
      else if (i === 4) await plugins();
      else if (i === 5) {
        const j = await io.menu('Appearance', ['Theme…', `View: ${C().view === 'simple' ? 'simple (hides thinking and tool lines)' : 'full'} (toggle)`, `Sidebar: ${C().sidebar ? 'on' : 'off'} (toggle)`]);
        if (j === 0) await pickTheme();
        else if (j === 1) { C().view = C().view === 'simple' ? 'full' : 'simple'; done(); }
        else if (j === 2) { io.toggleSidebar(); }
      } else if (i === 6) await computer();
      else if (i === 7) await dataFolder();
    }
  }

  return { open, pickModel, pickMode, pickEffort, pickProvider, pickTheme, connectors, skills, plugins, computer, dataFolder };
}

module.exports = { createSettings, EFFORTS };
