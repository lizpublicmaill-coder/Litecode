'use strict';
// Tiny terminal styling helpers (no dependencies). Colours switch off when output is not a terminal or NO_COLOR is set.
const on = !!process.stdout.isTTY && !process.env.NO_COLOR;
const THEMES = { purple: 141, green: 114, amber: 214, blue: 75, pink: 211, red: 203, light: 54, mono: null };
let accent = 141;
const c = (code, s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const ui = {
  on,
  purple: s => (accent === null ? c(1, s) : c('38;5;' + accent, s)),
  THEMES, themeName: () => Object.keys(THEMES).find(k => THEMES[k] === accent) || 'purple',
  setTheme(name) { if (name in THEMES) { accent = THEMES[name]; return true; } return false; }, dim: s => c(2, s), bold: s => c(1, s), red: s => c(31, s), green: s => c(32, s), yellow: s => c(33, s), cyan: s => c(36, s), ital: s => c(3, s),
  width: () => Math.min(process.stdout.columns || 90, 110),
};

/** Very small markdown pass: **bold**, `code`, ``` fences ```, # headings. Enough to read answers comfortably. */
function md(text) {
  let inCode = false;
  return String(text).split('\n').map(line => {
    if (/^\s*```/.test(line)) { inCode = !inCode; return ui.dim(line.trim().startsWith('```') && !inCode ? '└─' : '┌─ ' + line.trim().slice(3)); }
    if (inCode) return ui.dim('│ ') + ui.cyan(line);
    if (/^#{1,6}\s/.test(line)) return ui.bold(line.replace(/^#+\s*/, ''));
    return line.replace(/\*\*([^*]+)\*\*/g, (_, t) => ui.bold(t)).replace(/`([^`]+)`/g, (_, t) => ui.cyan(t));
  }).join('\n');
}

const short = (s, n = 100) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

/** One-line description of a tool call for the activity log. */
function describeCall(name, args) {
  let a = args; if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } } a = a || {};
  const pick = a.filePath || a.path || a.pattern || a.command || a.url || a.name || a.query || '';
  return `${name}${pick ? ' ' + short(pick, 80) : ''}`;
}

const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
function spinner(label) {
  if (!ui.on) return { stop() {}, set() {} };
  let i = 0, text = label;
  const draw = () => process.stdout.write('\r' + ui.dim(spinnerFrames[i++ % spinnerFrames.length] + ' ' + text) + '\x1b[K');
  const t = setInterval(draw, 90); draw();
  return { set(l) { text = l; }, stop() { clearInterval(t); process.stdout.write('\r\x1b[K'); } };
}

module.exports = { ui, md, short, describeCall, spinner };
