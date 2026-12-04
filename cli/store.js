'use strict';
// Saved conversations: one JSON file per chat in <data folder>/chats.
const fs = require('fs');
const path = require('path');
const { home } = require('./config');

const dir = () => path.join(home(), 'chats');
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const safe = id => /^[a-z0-9]+$/.test(String(id));

function save(chat) {
  if (!safe(chat.id) || !chat.history.length) return;
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(path.join(dir(), chat.id + '.json'), JSON.stringify({ ...chat, updated: Date.now() }));
}
function list() {
  let files = []; try { files = fs.readdirSync(dir()).filter(f => f.endsWith('.json')); } catch {}
  const out = [];
  for (const f of files) { try { const j = JSON.parse(fs.readFileSync(path.join(dir(), f), 'utf8')); if (safe(j.id)) out.push({ id: j.id, title: j.title || '(untitled)', updated: j.updated || 0, pinned: !!j.pinned, custom: !!j.customTitle }); } catch {} }
  return out.sort((a, b) => (b.pinned - a.pinned) || (b.updated - a.updated));
}
/** Change metadata (title, pinned) of a saved chat without bumping its position in the list. */
function patch(id, p) {
  if (!safe(id)) return false;
  const f = path.join(dir(), id + '.json'); let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return false; }
  fs.writeFileSync(f, JSON.stringify({ ...j, ...p, updated: j.updated })); return true;
}
function load(id) { if (!safe(id)) return null; try { const j = JSON.parse(fs.readFileSync(path.join(dir(), id + '.json'), 'utf8')); return Array.isArray(j.history) ? j : null; } catch { return null; } }
function remove(id) { if (safe(id)) try { fs.unlinkSync(path.join(dir(), id + '.json')); } catch {} }
const titleOf = history => { const m = history.find(h => h.role === 'user'); return m ? String(m.content).split('\n\n[Attached file:')[0].replace(/\s+/g, ' ').slice(0, 40) : '(untitled)'; };

module.exports = { newId, save, list, load, remove, patch, titleOf };
