'use strict';
// Git checkpoints: snapshots of the whole working tree (tracked AND untracked files, honoring .gitignore) stored as commits
// under refs/litecode/checkpoints/. Nothing here touches your branch, your index or your working files until you restore,
// and a restore first saves a safety checkpoint so it can itself be undone.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REF = 'refs/litecode/checkpoints/';
const IDENT = { GIT_AUTHOR_NAME: 'LiteCode', GIT_AUTHOR_EMAIL: 'litecode@localhost', GIT_COMMITTER_NAME: 'LiteCode', GIT_COMMITTER_EMAIL: 'litecode@localhost' };

function createCheckpoints(root) {
  const run = (args, { env = {}, input, raw } = {}) => {
    const r = spawnSync('git', args, { cwd: root, env: { ...process.env, ...IDENT, GIT_TERMINAL_PROMPT: '0', ...env }, input, encoding: raw ? 'buffer' : 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
    if (r.error) return { ok: false, out: '', err: r.error.message };
    return { ok: r.status === 0, out: r.stdout, err: String(r.stderr || '') };
  };
  let top = null, avail = null;
  function available() {
    if (avail === true) return true;   // a repo stays a repo; a non-repo is re-checked (the user may run git init)
    const t = run(['rev-parse', '--show-toplevel']); avail = t.ok; if (t.ok) top = t.out.trim();
    return avail;
  }
  const hasHead = () => run(['rev-parse', '--verify', '-q', 'HEAD']).ok;
  function branch() { if (!available()) return ''; const b = run(['symbolic-ref', '--short', '-q', 'HEAD']); return b.ok ? b.out.trim() : 'detached'; }

  /** Tree id of the working directory as it is right now, built in a temporary index. */
  function currentTree() {
    const idx = path.join(os.tmpdir(), 'lc-idx-' + crypto.randomBytes(6).toString('hex')), env = { GIT_INDEX_FILE: idx };
    try {
      if (hasHead()) run(['read-tree', 'HEAD'], { env });
      const a = run(['add', '-A', '--', ':/'], { env }); if (!a.ok) throw new Error('git add failed: ' + a.err.trim());
      run(['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', '.litecode'], { env });   // our own upload folder is not project history
      const w = run(['write-tree'], { env }); if (!w.ok) throw new Error('git write-tree failed: ' + w.err.trim());
      return w.out.trim();
    } finally { try { fs.unlinkSync(idx); } catch {} }
  }
  const list = (max = 30) => {
    if (!available()) return [];
    const r = run(['for-each-ref', '--sort=-creatordate', `--count=${max}`, '--format=%(refname)%09%(creatordate:unix)%09%(objectname)%09%(contents:subject)', REF.slice(0, -1)]);
    if (!r.ok) return [];
    return r.out.split('\n').filter(Boolean).map(l => { const [ref, t, sha, ...s] = l.split('\t'); return { id: ref.slice(REF.length), commit: sha, time: Number(t) * 1000, label: s.join('\t').replace(/^LiteCode checkpoint:\s*/, '') }; });
  };
  const treeOf = commit => run(['rev-parse', commit + '^{tree}']).out.trim();

  /** Save a checkpoint. Returns null if nothing changed since the newest one (and it is not forced). */
  function save(label, { force = false } = {}) {
    if (!available()) throw new Error('This folder is not inside a Git repository (or Git is not installed).');
    const tree = currentTree(), newest = list(1)[0];
    if (!force && newest && treeOf(newest.commit) === tree) return null;
    const args = ['commit-tree', tree, '-m', 'LiteCode checkpoint: ' + String(label || 'manual').replace(/\s+/g, ' ').slice(0, 120)];
    if (hasHead()) args.push('-p', 'HEAD');
    const c = run(args); if (!c.ok) throw new Error('git commit-tree failed: ' + c.err.trim());
    const id = Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
    const u = run(['update-ref', REF + id, c.out.trim()]); if (!u.ok) throw new Error('git update-ref failed: ' + u.err.trim());
    return { id, commit: c.out.trim(), label: String(label || 'manual'), time: Date.now() };
  }

  /** Files that differ between a checkpoint and the working directory now. */
  function diff(id) {
    if (!available()) throw new Error('Not a Git repository.');
    const cp = list(200).find(x => x.id === id); if (!cp) throw new Error('That checkpoint no longer exists.');
    const r = run(['diff-tree', '-r', '-z', '--raw', '--no-renames', treeOf(cp.commit), currentTree()]); if (!r.ok) throw new Error('git diff-tree failed: ' + r.err.trim());
    const parts = r.out.split('\0'), out = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(parts[i]); if (!m) continue;
      out.push({ mode: m[1], sha: m[3], status: m[5], path: parts[i + 1] });   // sha = the checkpoint's version
    }
    return out;
  }
  /** Put the working directory back to a checkpoint. Files created since are removed. A safety checkpoint is saved first. */
  function restore(id) {
    const changes = diff(id); const safety = save('Before restoring a checkpoint', { force: false });
    const restored = [], removed = [];
    for (const c of changes) {
      const abs = path.resolve(top, c.path);
      if (path.relative(top, abs).startsWith('..') || path.isAbsolute(path.relative(top, abs))) continue;
      if (c.status === 'A') { try { fs.unlinkSync(abs); removed.push(c.path); } catch {} continue; }   // exists now, did not then
      const blob = run(['cat-file', 'blob', c.sha], { raw: true }); if (!blob.ok) throw new Error('Could not read ' + c.path + ' from the checkpoint.');
      fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, blob.out);
      if (c.mode === '100755' && process.platform !== 'win32') { try { fs.chmodSync(abs, 0o755); } catch {} }
      restored.push(c.path);
    }
    return { restored, removed, safety: safety ? safety.id : null };
  }
  return { available, branch, list, save, diff, restore };
}
module.exports = { createCheckpoints };
