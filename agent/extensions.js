'use strict';
// Skills and plugins (folders on disk) + glue that turns them into agent tools.
//   skill   = <dir>/SKILL.md with "---\nname:\ndescription:\n---" frontmatter, plus optional supporting files
//   plugin  = folder with plugin.json (or .claude-plugin/plugin.json), optional skills/*/SKILL.md and .mcp.json
const fs = require('fs');
const path = require('path');
const { openWorkspace, resolveInside, ToolError } = require('./workspace');
const { openServers } = require('./mcp');

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_FILES = 2000, MAX_BYTES = 20 * 1024 * 1024;

function parseSkill(text) {
  const m = String(text).replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = {}; let body = String(text);
  if (m) {
    body = m[2];
    for (const line of m[1].split(/\r?\n/)) { const k = line.match(/^([A-Za-z_-]+):\s*(.*)$/); if (k) meta[k[1].toLowerCase()] = k[2].trim().replace(/^(["'])(.*)\1$/, '$2'); }
  }
  return { name: meta.name || '', description: meta.description || '', body: body.trim() };
}

/** List skills found directly under `root` (each child folder holding SKILL.md). */
function scanSkills(root, source, prefix = '') {
  const out = [];
  let ents = []; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name), file = path.join(dir, 'SKILL.md');
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      const s = parseSkill(fs.readFileSync(file, 'utf8'));
      const base = NAME_RE.test(s.name) ? s.name : e.name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64);
      if (!base) continue;
      out.push({ id: prefix + base, name: base, description: s.description.slice(0, 500), dir, source });
    } catch {}
  }
  return out;
}

function saveSkill(skillsDir, { name, description, body }) {
  name = String(name || '').trim().toLowerCase();
  if (!NAME_RE.test(name)) throw new Error('Skill name: lowercase letters, digits, "-" or "_" (max 64).');
  if (!String(description || '').trim()) throw new Error('Add a short description (it tells the model when to use the skill).');
  const dir = path.join(skillsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const desc = String(description).replace(/[\r\n]+/g, ' ').trim();
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\n${String(body || '').trim()}\n`);
  return name;
}
function deleteSkill(skillsDir, name) {
  if (!NAME_RE.test(String(name))) throw new Error('Bad skill name');
  fs.rmSync(path.join(skillsDir, name), { recursive: true, force: true });
}
function readSkill(dir) { return parseSkill(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')); }

/** Copy a folder without following symlinks; skips .git; enforces size limits. Returns bytes copied. */
function copyTree(src, dst) {
  let files = 0, bytes = 0;
  (function walk(s, d) {
    fs.mkdirSync(d, { recursive: true });
    for (const e of fs.readdirSync(s, { withFileTypes: true })) {
      if (e.name === '.git' || e.isSymbolicLink()) continue;
      const sp = path.join(s, e.name), dp = path.join(d, e.name);
      if (e.isDirectory()) walk(sp, dp);
      else if (e.isFile()) {
        const sz = fs.statSync(sp).size;
        if (++files > MAX_FILES || (bytes += sz) > MAX_BYTES) throw new Error('Folder is too large to install (max 2000 files / 20 MB).');
        fs.copyFileSync(sp, dp);
      }
    }
  })(src, dst);
  return bytes;
}

/** Install a skill folder (must contain SKILL.md) into skillsDir. Returns the skill name. */
function importSkillFolder(skillsDir, src) {
  if (!fs.existsSync(path.join(src, 'SKILL.md'))) throw new Error('That folder has no SKILL.md.');
  const s = parseSkill(fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8'));
  const name = (NAME_RE.test(s.name) ? s.name : path.basename(src).toLowerCase().replace(/[^a-z0-9_-]/g, '-')).slice(0, 64);
  if (!NAME_RE.test(name)) throw new Error('Could not derive a valid skill name.');
  const dst = path.join(skillsDir, name);
  fs.rmSync(dst, { recursive: true, force: true });
  copyTree(src, dst);
  return name;
}

/* -------------------------------- plugins -------------------------------- */
function readManifest(dir) {
  for (const f of ['plugin.json', path.join('.claude-plugin', 'plugin.json')]) {
    try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (j && typeof j === 'object') return j; } catch {}
  }
  return null;
}
function normalizeServers(obj, pluginDir) {
  const sub = v => (typeof v === 'string' ? v.split('${CLAUDE_PLUGIN_ROOT}').join(pluginDir).split('${PLUGIN_ROOT}').join(pluginDir) : v);
  const out = [];
  for (const [name, c] of Object.entries(obj || {})) {
    if (!c || typeof c !== 'object') continue;
    const http = !!c.url && !c.command;
    out.push(http
      ? { name, type: 'http', url: sub(c.url), headers: c.headers || {} }
      : { name, type: 'stdio', command: sub(c.command), args: (c.args || []).map(sub), env: Object.fromEntries(Object.entries(c.env || {}).map(([k, v]) => [k, sub(v)])), cwd: pluginDir });
  }
  return out;
}
function describePlugin(dir) {
  const m = readManifest(dir) || {};
  let mcp = m.mcpServers;
  if (!mcp) { try { const j = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')); mcp = j.mcpServers || j; } catch {} }
  const name = String(m.name || path.basename(dir)).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  return { name, version: String(m.version || ''), description: String(m.description || '').slice(0, 500), dir,
    skills: scanSkills(path.join(dir, 'skills'), 'plugin:' + name, name + ':'), servers: normalizeServers(typeof mcp === 'object' ? mcp : {}, dir) };
}
function installPlugin(pluginsDir, src) {
  if (!readManifest(src) && !fs.existsSync(path.join(src, 'skills')) && !fs.existsSync(path.join(src, '.mcp.json')))
    throw new Error('That folder does not look like a plugin (needs plugin.json, a skills/ folder or .mcp.json).');
  const info = describePlugin(src);
  if (!NAME_RE.test(info.name)) throw new Error('Plugin name is not valid.');
  const dst = path.join(pluginsDir, info.name);
  fs.rmSync(dst, { recursive: true, force: true });
  copyTree(src, dst);
  return info.name;
}
function listPlugins(pluginsDir) {
  let ents = []; try { ents = fs.readdirSync(pluginsDir, { withFileTypes: true }); } catch {}
  return ents.filter(e => e.isDirectory()).map(e => describePlugin(path.join(pluginsDir, e.name)));
}
function removePlugin(pluginsDir, name) {
  if (!NAME_RE.test(String(name))) throw new Error('Bad plugin name');
  fs.rmSync(path.join(pluginsDir, name), { recursive: true, force: true });
}

/* ---------------------- everything the agent gets for one run ---------------------- */
/**
 * state = { mcp:[server], skillsOff:[id], plugins:{name:{enabled,servers:{sname:bool}}} }
 * Returns { tools, skills, errors, close } where tools are dispatcher "extra tools".
 */
async function buildExtensions({ skillsDir, pluginsDir, state = {}, mode = 'normal', fetchImpl, timeoutMs }) {
  const off = new Set(state.skillsOff || []);
  const plugins = listPlugins(pluginsDir).filter(p => state.plugins?.[p.name]?.enabled !== false);
  const skills = [...scanSkills(skillsDir, 'user'), ...plugins.flatMap(p => p.skills)].filter(s => !off.has(s.id));
  const tools = [];
  if (skills.length) {
    const byId = new Map(skills.map(s => [s.id, s]));
    tools.push({
      name: 'skill', readOnly: true, auto: true,
      description: 'Load the full instructions of a skill (listed in the system prompt), or read one of its supporting files. Call this before doing a task a skill covers.',
      parameters: { type: 'object', properties: {
        name: { type: 'string', description: 'Skill name.' },
        file: { type: 'string', description: 'Optional supporting file inside the skill folder (relative path).' } }, required: ['name'] },
      run: async ({ name, file }) => {
        const s = byId.get(String(name));
        if (!s) throw new ToolError(`Unknown skill "${name}". Available: ${[...byId.keys()].join(', ')}`);
        if (!file) {
          const { body } = readSkill(s.dir);
          const files = []; (function walk(d, rel) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isSymbolicLink()) continue; const r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else if (r !== 'SKILL.md' && files.length < 100) files.push(r); } })(s.dir, '');
          return { ok: true, name: s.id, instructions: body.slice(0, 60000), files, note: files.length ? 'Read supporting files with skill({name, file}). To run a script, use bash with its absolute path: ' + s.dir : undefined };
        }
        const { abs } = resolveInside(openWorkspace(s.dir), file);
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) throw new ToolError('Binary file');
        return { ok: true, file, content: buf.toString('utf8').slice(0, 60000) };
      },
    });
  }
  let mcp = { tools: [], errors: [], close() {} };
  if (mode !== 'readonly') {
    const servers = (state.mcp || []).filter(s => s && s.enabled !== false);
    for (const p of plugins) for (const s of p.servers) if (state.plugins?.[p.name]?.servers?.[s.name] === true) servers.push({ ...s, name: `${p.name}-${s.name}`, ask: true });
    mcp = await openServers(servers, { fetchImpl, timeoutMs });
  }
  return { tools: [...tools, ...mcp.tools], skills: skills.map(s => ({ name: s.id, description: s.description })), errors: mcp.errors, mcpServers: [...new Set(mcp.tools.map(t => t.server))], close: mcp.close };
}

module.exports = { parseSkill, scanSkills, saveSkill, deleteSkill, readSkill, importSkillFolder, describePlugin, installPlugin, listPlugins, removePlugin, buildExtensions, copyTree, NAME_RE };
