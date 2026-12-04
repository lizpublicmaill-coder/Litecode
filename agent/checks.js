'use strict';
// After the agent writes a file: (1) tidy it with the project's own formatter, if one is installed,
// (2) run a quick error check and hand the problems back to the agent so it can fix them itself.
// No shell is used: tools run as `node <script>` or as a plain program with the file as an argument.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const NODE = () => (process.versions.electron ? { cmd: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } } : process.pkg ? { cmd: 'node', env: {} } : { cmd: process.execPath, env: {} });
function run(cmd, args, { cwd, timeout = 30000, env = {} } = {}) {
  return new Promise(resolve => {
    try { execFile(cmd, args, { cwd, timeout, windowsHide: true, maxBuffer: 2e6, env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ ok: !err, missing: !!(err && err.code === 'ENOENT'), out: String(stdout || '') + String(stderr || '') })); } catch { resolve({ ok: false, missing: true, out: '' }); }
  });
}
function localScript(root, pkg, rels) {   // path to a JS entry inside node_modules/<pkg>, found via its package.json
  const dir = path.join(root, 'node_modules', pkg);
  for (const r of rels) { const f = path.join(dir, r); if (fs.existsSync(f)) return f; }
  return null;
}
const hasAny = (root, names) => names.some(n => fs.existsSync(path.join(root, n)));
const PRETTIER_CFG = ['.prettierrc', '.prettierrc.json', '.prettierrc.yml', '.prettierrc.yaml', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs', '.prettierrc.toml'];
const WEB = /\.(m?[jt]sx?|cjs|json|css|scss|html|vue|md|ya?ml)$/i;

async function format(root, abs) {
  const ext = path.extname(abs).toLowerCase();
  if (WEB.test(abs) && hasAny(root, PRETTIER_CFG)) {
    const p = localScript(root, 'prettier', ['bin/prettier.cjs', 'bin-prettier.js', 'bin/prettier.js']);
    if (p) { const n = NODE(); const r = await run(n.cmd, [p, '--write', abs], { cwd: root, env: n.env }); return r.ok ? 'prettier' : null; }
  }
  if (ext === '.go') { const r = await run('gofmt', ['-w', abs], { cwd: root }); return r.ok ? 'gofmt' : null; }
  if (ext === '.py' && hasAny(root, ['ruff.toml', '.ruff.toml', 'pyproject.toml'])) { const r = await run('ruff', ['format', abs], { cwd: root }); return r.ok ? 'ruff' : null; }
  if (ext === '.rs') { const r = await run('rustfmt', ['--edition', '2021', abs], { cwd: root }); return r.ok ? 'rustfmt' : null; }
  return null;
}

async function check(root, abs, rel) {
  const ext = path.extname(abs).toLowerCase();
  if (ext === '.json') { try { JSON.parse(fs.readFileSync(abs, 'utf8')); return ''; } catch (e) { return 'Invalid JSON: ' + e.message; } }
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    const n = NODE(); const r = await run(n.cmd, ['--check', abs], { cwd: root, env: n.env });
    return r.ok || r.missing ? '' : r.out.split('\n').filter(l => l.trim() && !/^\s*at /.test(l) && !/^Node\.js v/.test(l)).slice(0, 8).join('\n');
  }
  if (ext === '.py') {
    for (const py of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
      const r = await run(py, ['-m', 'py_compile', abs], { cwd: root }); if (r.missing) continue;
      return r.ok ? '' : r.out.split('\n').filter(l => l.trim()).slice(-6).join('\n');
    }
    return '';
  }
  if (/\.(ts|tsx|mts|cts)$/.test(ext) && fs.existsSync(path.join(root, 'tsconfig.json'))) {
    const tsc = localScript(root, 'typescript', ['bin/tsc']); if (!tsc) return '';
    const n = NODE(); const r = await run(n.cmd, [tsc, '--noEmit', '-p', '.', '--pretty', 'false'], { cwd: root, env: n.env, timeout: 60000 });
    if (r.ok) return '';
    const norm = rel.split(path.sep).join('/');
    const mine = r.out.split('\n').filter(l => l.replace(/\\/g, '/').startsWith(norm + '(')).slice(0, 10);
    return mine.join('\n');   // only problems in the file just edited; the rest of the project is not the agent's concern here
  }
  return '';
}

// Returns text to show the agent (or '' when everything is fine).
async function afterEdit({ root, abs, rel, format: doFormat = true, checks: doChecks = true }) {
  const notes = [];
  if (doFormat) { try { const f = await format(root, abs); if (f) notes.push(`Formatted with ${f}.`); } catch {} }
  if (doChecks) { try { const c = await check(root, abs, rel); if (c) notes.push('Problems found in ' + rel + ' after this change (fix them if they are real errors):\n' + c); } catch {} }
  return notes.join('\n');
}
module.exports = { afterEdit, format, check };
