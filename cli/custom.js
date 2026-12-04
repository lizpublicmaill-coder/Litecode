'use strict';
// Your own slash commands and sub-agents, written as small markdown files.
//   <project>/.litecode/commands/review.md      -> /review      (body is the prompt; $ARGUMENTS is replaced by what you type after it)
//   <project>/.litecode/agents/reviewer.md      -> a sub-agent the main agent can delegate to ("mode: readonly" or "mode: general")
// The same folders inside LiteCode's data folder apply to every project. They are plain prompts, never code.
const fs = require('fs');
const path = require('path');
const cfgMod = require('./config');

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
function parse(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text); const meta = {}; let body = text;
  if (m) { body = m[2]; for (const line of m[1].split(/\r?\n/)) { const k = /^([A-Za-z_-]+):\s*(.*)$/.exec(line); if (k) meta[k[1].toLowerCase()] = k[2].trim().replace(/^["']|["']$/g, ''); } }
  return { meta, body: body.trim() };
}
function load(dirs) {
  const out = new Map();
  for (const dir of dirs) {   // later directories win (project over global)
    let names; try { names = fs.readdirSync(dir); } catch { continue; }
    for (const f of names.sort()) {
      if (!/\.md$/i.test(f)) continue; const name = f.replace(/\.md$/i, ''); if (!NAME.test(name)) continue;
      const abs = path.join(dir, f); try { const st = fs.statSync(abs); if (!st.isFile() || st.size > 40000) continue; const { meta, body } = parse(fs.readFileSync(abs, 'utf8')); if (body) out.set(name.toLowerCase(), { name: name.toLowerCase(), description: (meta.description || '').slice(0, 140), mode: meta.mode === 'general' ? 'general' : 'readonly', body: body.slice(0, 12000) }); } catch {}
    }
  }
  return [...out.values()];
}
const loadCommands = root => load([path.join(cfgMod.home(), 'commands'), path.join(root, '.litecode', 'commands')]);
const loadAgents = root => load([path.join(cfgMod.home(), 'agents'), path.join(root, '.litecode', 'agents')]);
const expand = (cmd, args) => (/\$ARGUMENTS/.test(cmd.body) ? cmd.body.split('$ARGUMENTS').join(args || '') : cmd.body + (args ? '\n\n' + args : ''));
module.exports = { loadCommands, loadAgents, expand, parse };
