'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createCheckpoints } = require('../cli/checkpoints');

const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const hasGit = !spawnSync('git', ['--version']).error;

test('checkpoints: not a repo is reported, not thrown, until you try to save', { skip: !hasGit }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-none-'));
  const c = createCheckpoints(d); assert.equal(c.available(), false); assert.deepEqual(c.list(), []); assert.throws(() => c.save('x'), /not inside a Git repository/);
});

test('checkpoints: save, dedupe, restore (modified, deleted and created files) and the safety checkpoint', { skip: !hasGit }, () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cp-repo-')));
  git(d, 'init', '-q'); fs.writeFileSync(path.join(d, '.gitignore'), 'ignored.txt\n.litecode/\n');
  fs.writeFileSync(path.join(d, 'a.txt'), 'one\n'); fs.mkdirSync(path.join(d, 'src')); fs.writeFileSync(path.join(d, 'src', 'b.txt'), 'bee\n'); fs.writeFileSync(path.join(d, 'ignored.txt'), 'keep me\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'u1\n');
  const index0 = fs.readFileSync(path.join(d, '.git', 'index'));
  const c = createCheckpoints(d); assert.equal(c.available(), true); assert.match(c.branch(), /\w+/);
  const cp1 = c.save('before the task'); assert.ok(cp1 && cp1.id);
  assert.equal(c.save('again'), null, 'unchanged tree is not saved twice');
  assert.deepEqual(fs.readFileSync(path.join(d, '.git', 'index')), index0, 'the real index is untouched');
  assert.equal(git(d, 'log', '--oneline').stdout.trim().split('\n').length, 1, 'no commits on the branch');

  fs.writeFileSync(path.join(d, 'a.txt'), 'CHANGED\n'); fs.unlinkSync(path.join(d, 'src', 'b.txt')); fs.writeFileSync(path.join(d, 'new.txt'), 'created later\n'); fs.writeFileSync(path.join(d, 'untracked.txt'), 'u2\n'); fs.writeFileSync(path.join(d, 'ignored.txt'), 'edited ignored\n');
  const ch = c.diff(cp1.id).map(x => x.status + ' ' + x.path).sort(); assert.deepEqual(ch, ['A new.txt', 'D src/b.txt', 'M a.txt', 'M untracked.txt']);
  const r = c.restore(cp1.id);
  assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'one\n'); assert.equal(fs.readFileSync(path.join(d, 'src', 'b.txt'), 'utf8'), 'bee\n'); assert.equal(fs.readFileSync(path.join(d, 'untracked.txt'), 'utf8'), 'u1\n');
  assert.equal(fs.existsSync(path.join(d, 'new.txt')), false); assert.equal(fs.readFileSync(path.join(d, 'ignored.txt'), 'utf8'), 'edited ignored\n', 'ignored files are left alone');
  assert.ok(r.safety, 'a safety checkpoint was saved first');
  // the restore itself can be undone
  c.restore(r.safety); assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'CHANGED\n'); assert.equal(fs.readFileSync(path.join(d, 'new.txt'), 'utf8'), 'created later\n');
  assert.ok(c.list().length >= 2); assert.match(c.list().find(x => x.id === cp1.id).label, /before the task/);
});

test('checkpoints: works in a repo with no commits yet', { skip: !hasGit }, () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cp-empty-'))); git(d, 'init', '-q');
  fs.writeFileSync(path.join(d, 'x.txt'), '1'); const c = createCheckpoints(d), cp = c.save('start'); assert.ok(cp);
  fs.writeFileSync(path.join(d, 'x.txt'), '2'); c.restore(cp.id); assert.equal(fs.readFileSync(path.join(d, 'x.txt'), 'utf8'), '1');
});
