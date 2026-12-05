'use strict';
/* LiteCode window UI. Talks to the local server (cli/serve.js): GET /api/events (live updates) + POST /api/* */
const $ = s => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, ''); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
};
const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-lc': '1' }, body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch {}
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
};
let toastTimer;
const toast = m => { document.querySelectorAll('.toast').forEach(t => t.remove()); const t = el('div', { class: 'toast', text: m }); document.body.append(t); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), 4200); };
/** POST and show errors as a toast; resolves to null on failure. */
const act = async (path, body) => { try { return await api(path, body || {}); } catch (e) { toast(e.message); return null; } };
const ICON = {
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
};

const st = { cfg: { providers: [], mcp: [], recent: [], ext: {} }, items: [], tokens: { in: 0, out: 0, cost: 0 }, chats: [], chatId: '', running: false, root: '', rootName: '', presets: [], connectorPresets: [], firstRun: false, home: '', platform: '' };
const ACCENTS = { purple: '#af87ff', green: '#4cc38a', amber: '#f0b429', blue: '#5aa9ff', pink: '#ff7eb6', red: '#ff6b6b' };
const EFFORTS = [['auto', 'Auto', 'Provider default'], ['low', 'Low', 'Fast, little thinking'], ['medium', 'Medium', 'Balanced'], ['high', 'High', 'Thinks harder'], ['max', 'Max', 'Maximum effort']];
const MODES = [['agent', 'Build', 'Reads and edits files, runs commands (asks first)'], ['plan', 'Plan', 'Read-only: explores and proposes'], ['chat', 'Chat', 'No tools, just conversation']];

/* ------------------------------ markdown ------------------------------ */
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function inline(s) {
  s = esc(s);
  const codes = []; s = s.replace(/`([^`\n]+)`/g, (m, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (m, i) => '<code>' + codes[+i] + '</code>');
}
function md(src) {
  const blocks = [];
  src = String(src).replace(/```([\w+-]*)[^\n]*\n([\s\S]*?)(```|$)/g, (m, lang, code) => { blocks.push(`<div class="code"><div class="codehead"><span>${esc(lang || 'text')}</span><button data-copy>Copy</button></div><pre><code>${esc(code.replace(/\n$/, ''))}</code></pre></div>`); return '\n\u0001' + (blocks.length - 1) + '\u0001\n'; });
  const lines = src.split('\n'), out = []; let i = 0;
  const isTable = k => /^\s*\|.*\|\s*$/.test(lines[k] || '') && /^\s*\|?\s*:?-{2,}/.test(lines[k + 1] || '');
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = /^\u0001(\d+)\u0001$/.exec(l.trim()))) { out.push(blocks[+m[1]]); i++; continue; }
    if ((m = /^(#{1,4})\s+(.*)$/.exec(l))) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (/^\s*([-*_])\1{2,}\s*$/.test(l)) { out.push('<hr>'); i++; continue; }
    if (isTable(i)) {
      const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const head = cells(l); i += 2; const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push('<table><thead><tr>' + head.map(c => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>' + rows.map(r => '<tr>' + r.map(c => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') + '</tbody></table>'); continue;
    }
    if (/^\s*>\s?/.test(l)) { const q = []; while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, '')); out.push(`<blockquote>${inline(q.join(' '))}</blockquote>`); continue; }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const ordered = /^\s*\d/.test(l), items = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.map(t => `<li>${inline(t)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`); continue;
    }
    const p = []; while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\s*([-*+]|\d+[.)])\s+|\s*>|\u0001)/.test(lines[i]) && !isTable(i)) p.push(lines[i++]);
    if (!p.length) { out.push(`<p>${inline(lines[i++])}</p>`); continue; }
    out.push(`<p>${inline(p.join('\n')).replace(/\n/g, '<br>')}</p>`);
  }
  return out.join('');
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-copy]'); if (!b) return;
  const code = b.closest('.code').querySelector('code').textContent;
  navigator.clipboard.writeText(code).then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200); }).catch(() => toast('Could not copy'));
});

/* ------------------------------- theme ------------------------------- */
function applyTheme() {
  const a = st.cfg.appearance || 'dark', dark = a === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : a !== 'light';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const root = document.documentElement.style;
  root.setProperty('--accent', ACCENTS[st.cfg.accent] || ACCENTS.purple); root.setProperty('--accent-fg', '#14101f');
  document.body.classList.toggle('simple', st.cfg.view === 'simple');
  $('#app').classList.toggle('nosb', st.cfg.sidebar === false);
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

/* ---------------------------- popup menus ---------------------------- */
let closePop = null;
function popup(anchor, items, { up = true, align = 'left' } = {}) {
  if (closePop) closePop();
  const pop = el('div', { class: 'pop' });
  items.forEach(it => {
    if (it.sep) return pop.append(el('hr'));
    if (it.header) return pop.append(el('div', { class: 'hd', text: it.header }));
    pop.append(el('button', { class: 'it', onclick: () => { close(); it.run && it.run(); } }, el('span', { class: 'ck', text: it.checked ? '✓' : '' }), el('span', { text: it.label }), it.desc ? el('span', { class: 'd', text: it.desc }) : null));
  });
  document.body.append(pop);
  const r = anchor.getBoundingClientRect(), pr = pop.getBoundingClientRect();
  let x = align === 'right' ? r.right - pr.width : r.left; x = Math.max(8, Math.min(x, innerWidth - pr.width - 8));
  let y = up ? r.top - pr.height - 6 : r.bottom + 6; if (y < 8) y = r.bottom + 6; if (y + pr.height > innerHeight - 8) y = Math.max(8, innerHeight - pr.height - 8);
  pop.style.left = x + 'px'; pop.style.top = y + 'px'; anchor.classList.add('open');
  const off = e => { if (!pop.contains(e.target)) close(); }, key = e => { if (e.key === 'Escape') { close(); e.stopPropagation(); } };
  function close() { pop.remove(); anchor.classList.remove('open'); document.removeEventListener('mousedown', off, true); document.removeEventListener('keydown', key, true); closePop = null; }
  setTimeout(() => document.addEventListener('mousedown', off, true), 0); document.addEventListener('keydown', key, true);
  closePop = close; return close;
}

/* ----------------------------- messages ----------------------------- */
const NAMES = { task: 'Sub-agent', bash: 'Shell', read: 'Read', write: 'Write', edit: 'Edit', glob: 'Glob', grep: 'Grep', list: 'List', webfetch: 'Fetch', skill: 'Skill', windows: 'Screen', screenshot: 'Screen', mouse: 'Mouse', type_text: 'Keyboard', press_keys: 'Keyboard', launch: 'Launch', focus_window: 'Window', close_window: 'Window', clipboard: 'Clipboard' };
const TI = {
  read: ['t-read', '<path d="M6 3h8l4 4v14H6z"/><path d="M9 12h6M9 16h6"/>'], list: ['t-read', '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'],
  edit: ['t-edit', '<path d="M4 20l1-4L16 5l3 3L8 19z"/>'], write: ['t-edit', '<path d="M4 20l1-4L16 5l3 3L8 19z"/>'],
  bash: ['t-shell', '<path d="M4 6l6 6-6 6M12 19h8"/>'],
  grep: ['t-search', '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>'], glob: ['t-search', '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>'],
  webfetch: ['t-web', '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>'],
  task: ['t-agent', '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="12" r="2.5"/><path d="M6 8.5v7M8 6c6 0 8 2 8 4.5"/>'], skill: ['t-agent', '<path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>'],
};
const toolIcon = n => { const [cls, p] = TI[n] || ['t-other', '<circle cx="12" cy="12" r="3"/>']; const i = el('i', { class: cls }); i.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' + p + '</svg>'; return i; };
const iconRow = names => el('span', { class: 'ti' }, ...[...new Set(names)].slice(0, 4).map(toolIcon));
const dispName = n => NAMES[n] || (String(n).startsWith('mcp_') ? String(n).split('_')[1] : n);
const col = () => $('#col');

function diffBox(detail) {
  const lines = String(detail || '').split('\n');
  if (!lines[0].startsWith('@@')) return el('pre', { class: 'diff' }, ...lines.map(l => el('div', { class: 'ctx', text: l || ' ' })));
  return el('div', { class: 'diff' }, ...lines.map(l => el('div', { class: l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx', text: l || ' ' })));
}

function callRow(c) {
  const wrap = el('div', { class: 'callwrap' + (c.status === 'run' ? ' live' : '') });
  const row = el('div', { class: 'call' + (c.out ? ' has-out' : ''), onclick: () => { if (c.out) wrap.classList.toggle('open'); } },
    el('span', { class: 'st ' + (c.status === 'ok' ? 'ok' : c.status === 'err' ? 'err' : ''), text: c.status === 'ok' ? '✓' : c.status === 'err' ? '✗' : '…' }), iconRow([c.name]), el('span', { class: 'nm', text: dispName(c.name) }), el('span', { class: 'lb', text: c.label || '' }), c.error ? el('span', { class: 'er', text: c.error }) : null,
    c.name === 'bash' && c.status === 'run' ? el('button', { class: 'killbtn', title: 'Stop this command only. The agent keeps going.', text: 'Stop command', onclick: e => { e.stopPropagation(); act('/api/kill', { callId: c.id }); } }) : null);
  wrap.append(row); if (c.out) wrap.append(el('pre', { class: 'out', text: c.out }));
  return wrap;
}
function renderItem(it) {
  let n;
  switch (it.kind) {
    case 'user': n = el('div', { class: 'msg user' }, el('div', { class: 'urow' }, versionArrows(it), it.text ? el('div', { class: 'bubble', text: it.text }) : null), it.files && it.files.length ? el('div', { class: 'files' }, ...it.files.map(f => el('div', { class: 'fchip' }, el('span', { class: 'n', text: f.name }), el('span', { class: 'z', text: fmtSize(f.size || 0) })))) : null, userActions(it)); break;
    case 'assistant': { n = el('div', { class: 'msg assistant' + (it.live ? ' live' : '') }, el('div', { class: 'md' }), el('button', { class: 'cpy', title: 'Copy', text: 'Copy', onclick: e => copyText(it.text, e.currentTarget) })); n.firstChild.innerHTML = md(it.text); break; }
    case 'subagent': {
      const run = it.status === 'run';
      n = el('details', { class: 'line sub' + (it.status === 'err' ? ' bad' : '') },
        el('summary', {}, run ? el('span', { class: 'spin' }) : el('span', { class: 'st ' + (it.status === 'ok' ? 'ok' : 'err'), text: it.status === 'ok' ? '✓' : '✗' }), iconRow(['task']), el('b', { text: 'Sub-agent' }), el('span', { class: 'subt', text: it.title || '' }), el('span', { class: 'tag', text: it.agent === 'general' ? 'can edit' : 'read-only' }), it.calls && it.calls.length ? el('span', { class: 'subn', text: it.calls.length + (it.calls.length === 1 ? ' step' : ' steps') }) : null),
        el('div', { class: 'calls' }, ...(it.calls || []).map(c => el('div', { class: 'call' }, el('span', { class: 'st ' + (c.status === 'ok' ? 'ok' : c.status === 'err' ? 'err' : ''), text: c.status === 'ok' ? '✓' : c.status === 'err' ? '✗' : '…' }), el('span', { class: 'nm', text: dispName(c.name) }), el('span', { class: 'lb', text: c.label || '' }), c.error ? el('span', { class: 'er', text: c.error }) : null))),
        it.result ? el('div', { class: 'md subres' }) : null);
      const rb = n.querySelector('.subres'); if (rb) rb.innerHTML = md(it.result);
      if (run) n.open = true;
      break;
    }
    case 'thought': n = el('details', { class: 'line' + (it.live ? ' live' : '') }, el('summary', {}, it.live ? el('span', { class: 'spin' }) : null, it.live ? 'Thinking' : 'Used 1 ', it.live ? null : el('b', { text: 'Thought' })), el('div', { class: 'thought', text: it.text })); if (it.live) n.open = true; break;
    case 'tools': {
      const names = [...new Set(it.calls.map(c => dispName(c.name)))], running = it.calls.some(c => c.status === 'run');
      n = el('details', { class: 'line' },
        el('summary', {}, running ? el('span', { class: 'spin' }) : iconRow(it.calls.map(c => c.name)), running ? 'Working · ' : 'Used ', it.calls.length > 1 ? it.calls.length + ' ' : '', el('b', { text: names.join(', ') })),
        el('div', { class: 'calls' }, ...it.calls.map(callRow)));
      if (running && it.calls.some(c => c.out)) n.open = true;
      break;
    }
    case 'stall': n = el('div', { class: 'card stall' }, el('div', { class: 'hd' }, el('span', { class: 'spin' }), el('span', { text: `Still thinking… no reply for ${it.minutes} min` }), el('span', { class: 'spacer' })),
        el('div', { class: 'sub', text: `The model is working on a hard one. LiteCode will keep waiting up to ${it.maxMinutes} minutes.` }),
        el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Keep waiting', onclick: () => act('/api/stall') }), el('button', { class: 'btn', text: 'Stop', onclick: () => act('/api/stop') }))); break;
    case 'confirm': {
      const pending = it.status === 'pending', r = it.req || {};
      n = el('div', { class: 'card' + (r.danger ? ' danger' : '') },
        el('div', { class: 'hd' }, el('span', { text: r.danger ? '⚠' : '?' }), el('span', { text: r.summary || 'Approval needed' }), el('span', { class: 'spacer' }), pending ? null : el('span', { class: 'sub', text: it.status === 'allowed' ? '✓ Allowed' : '✗ Denied' })),
        r.detail || pending ? el('div', { class: 'bd' }, r.detail ? diffBox(r.detail) : null,
          pending ? el('div', { class: 'actions' },
            el('button', { class: 'btn primary', onclick: () => act('/api/respond', { id: it.id, allow: true }) }, 'Allow'),
            r.remember ? el('button', { class: 'btn', title: 'Saved in Settings → Permissions. Dangerous commands always ask.', onclick: () => act('/api/respond', { id: it.id, allow: true, remember: true }) }, r.remember) : null,
            r.danger ? null : el('button', { class: 'btn', title: 'Approve everything (except dangerous commands) until you close the app', onclick: () => act('/api/respond', { id: it.id, allow: true, always: true }) }, 'Allow all this session'),
            el('button', { class: 'btn danger', onclick: () => act('/api/respond', { id: it.id, allow: false }) }, 'Deny')) : null) : null);
      break;
    }
    case 'question': {
      const answered = it.answer !== null && it.answer !== undefined;
      const own = el('input', { type: 'text', placeholder: 'Or type your own answer…', onkeydown: e => { if (e.key === 'Enter' && own.value.trim()) act('/api/respond', { id: it.id, choice: own.value.trim() }); } });
      n = el('div', { class: 'card' }, el('div', { class: 'hd' }, 'Questions', el('span', { class: 'sub', text: answered ? '1 answered' : 'waiting for you' })),
        el('div', { class: 'bd' }, el('div', { text: it.question }), answered ? el('div', { class: 'ans', text: it.answer || '(no answer)' })
          : el('div', {}, el('div', { class: 'opts' }, ...(it.options || []).map(o => el('button', { class: 'opt', text: o, onclick: () => act('/api/respond', { id: it.id, choice: o }) }))), el('div', { style: 'margin-top:8px' }, own))));
      break;
    }
    case 'divider': n = el('div', { class: 'divider', text: it.text || '' }); break;
    case 'checkpoint': n = el('div', { class: 'cpline' }, el('span', { class: 'cpdot' }), el('span', { text: 'Checkpoint saved' }), el('button', { class: 'ghost', text: 'Restore…', onclick: () => openCheckpoints(it.id) })); break;
    case 'error': n = el('div', { class: 'errline', text: it.text }); break;
    default: n = el('div', { class: 'notice', text: it.text || '' });
  }
  n.dataset.id = it.id;
  const nx = nextArrow(it); if (nx) { n.classList.add('vnext'); n.prepend(nx); }
  return n;
}
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); } catch { const t = el('textarea', { style: 'position:fixed;opacity:0' }); t.value = text; document.body.append(t); t.select(); try { document.execCommand('copy'); } catch {} t.remove(); }
  if (btn) { const o = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => btn.textContent = o, 1200); }
}
function renderQueue() {
  let box = $('#queue'); if (!box) { box = el('div', { id: 'queue' }); $('#composer').insertBefore(box, $('#files')); }
  box.innerHTML = '';
  (st.queue || []).forEach(q => box.append(el('div', { class: 'qchip', title: 'Runs after the current task' }, el('span', { class: 'qn', text: 'Queued' }), el('span', { class: 'qt', text: q.text || (q.files + ' file(s)') }), el('button', { class: 'x', title: 'Remove', text: '×', onclick: () => act('/api/queue/remove', { id: q.id }) }))));
}
/* under each of your prompts: < 2/3 > to flip between versions, edit, copy */
const canRedoAt = idx => idx >= 0 && !st.items.slice(idx).some(i => i.kind === 'divider');
const verGo = (idx, v, d) => () => { if (st.running) return toast('Wait for the current task to finish'); act('/api/version', { ui: idx, to: v.cur + d }); };
function versionArrows(it) {   // "<" on the left of your prompt
  const idx = st.items.indexOf(it), v = it.ver; if (!(v && v.n > 1 && canRedoAt(idx))) return null;
  return el('div', { class: 'vsw', title: `Version ${v.cur + 1} of ${v.n}` }, el('button', { title: 'Previous version', text: '‹', disabled: v.cur <= 0 ? '' : null, onclick: verGo(idx, v, -1) }));
}
function nextArrow(it) {       // ">" on the left of the AI's reply (the first thing after your prompt)
  if (it.kind === 'user') return null;
  const idx = st.items.indexOf(it), pu = st.items[idx - 1]; if (!(pu && pu.kind === 'user' && pu.ver && pu.ver.n > 1 && canRedoAt(idx - 1))) return null;
  const v = pu.ver;
  return el('div', { class: 'vsw vnx', title: `Version ${v.cur + 1} of ${v.n}` }, el('button', { title: 'Next version', text: '›', disabled: v.cur >= v.n - 1 ? '' : null, onclick: verGo(idx - 1, v, 1) }));
}
function userActions(it) {
  const idx = st.items.indexOf(it), v = it.ver, row = el('div', { class: 'uact' });
  if (v && v.n > 1 && canRedoAt(idx)) row.append(el('span', { class: 'vn', text: `${v.cur + 1}/${v.n}` }));
  if (canRedoAt(idx)) row.append(el('button', { class: 'vb ed', title: 'Edit this prompt and send it again', text: '✎ Edit', onclick: () => { if (st.running) return toast('Wait for the current task to finish'); editMsg(it); } }));
  if (it.text) row.append(el('button', { class: 'vb ed', title: 'Copy', text: 'Copy', onclick: e => copyText(it.text, e.currentTarget) }));
  return row;
}
function renderActions() {
  document.querySelectorAll('.retrybar').forEach(x => x.remove());
  if (st.running || !st.items.length) return;
  const lastUser = [...st.items].reverse().find(i => i.kind === 'user'); if (!lastUser) return;
  const lastA = [...st.items].reverse().find(i => i.kind === 'assistant');
  const bar = el('div', { class: 'retrybar' },
    el('button', { class: 'ghost', title: 'Run the last prompt again', onclick: () => act('/api/retry', {}) }, '↻ Retry'),
    lastA ? el('button', { class: 'ghost', onclick: e => copyText(lastA.text, e.currentTarget) }, 'Copy answer') : null);
  col().append(bar);
}
function editMsg(u) {
  const ui = st.items.indexOf(u);
  const node = col().querySelector(`[data-id="${u.id}"]`); if (!node) return;
  const ta = el('textarea', { class: 'editbox', rows: 3 }); ta.value = u.text || '';
  const box = el('div', { class: 'editwrap' }, ta, el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Save & resend', onclick: () => { const v = ta.value.trim(); if (v || (u.files && u.files.length)) act('/api/retry', { ui, text: v }); } }), el('button', { class: 'btn', text: 'Cancel', onclick: () => renderMessages() })));
  node.replaceWith(box); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}
/* ---- servers (build on a server over SSH) ---- */
const rem = { live: {}, redraw: null };
async function openServers() {
  const wrap = el('div', { class: 'mcol' });
  const m = modal(true, wrap); m.box.style.width = 'min(640px, 94vw)';
  const field = (label, input, hint) => el('label', { class: 'fld' }, el('span', { text: label }), input, hint ? el('small', { text: hint }) : null);
  const draw = async () => {
    let servers = []; try { servers = (await api('/api/servers', {})).servers; } catch (e) { wrap.innerHTML = ''; wrap.append(el('p', { class: 'lead', text: e.message })); return; }
    wrap.innerHTML = '';
    wrap.append(el('h2', { text: 'Work on a server', style: 'margin:0 0 4px' }), el('p', { class: 'lead', text: 'LiteCode runs on the server over SSH, so the agent edits files and runs builds there, like a cloud workspace. It opens in its own window. Needs Node.js 18+ on a Linux or macOS server and an SSH key (no passwords).' }));
    if (!servers.length) wrap.append(el('div', { class: 'empty-chats', text: 'No servers yet.' }));
    servers.forEach(s => {
      const l = rem.live[s.id] || {}, state = l.state || s.state || 'off';
      const row = el('div', { class: 'srvrow' }, el('div', { class: 'srvinfo' }, el('b', { text: s.name }), el('span', { class: 'srvhost', text: s.host + (s.port !== 22 ? ':' + s.port : '') + ' · ' + s.folder })),
        el('span', { class: 'srvstate' + (state === 'ok' ? ' ok' : state === 'err' ? ' bad' : ''), text: state === 'run' ? (l.msg || 'Connecting…') : state === 'ok' ? 'Connected' : state === 'err' ? 'Failed' : '' }),
        state === 'ok' || state === 'run' ? el('button', { class: 'btn', text: 'Disconnect', onclick: async () => { await act('/api/servers/disconnect', { id: s.id }); } })
          : el('button', { class: 'btn primary', text: 'Connect', onclick: async () => { rem.live[s.id] = { state: 'run', msg: 'Connecting…' }; draw(); await act('/api/servers/connect', { id: s.id }); } }),
        el('button', { class: 'iconbtn', title: 'Edit', text: '✎', onclick: () => form(s) }), el('button', { class: 'iconbtn', title: 'Remove', text: '✕', onclick: async () => { if (!confirm('Remove "' + s.name + '"?')) return; await act('/api/servers/remove', { id: s.id }); draw(); } }));
      wrap.append(row);
      if (state === 'err') {
        const box = el('div', { class: 'srverr' }, el('div', { text: l.msg || 'Could not connect.' }));
        if (l.code === 'hostkey') box.append(el('button', { class: 'btn', text: 'Trust this server and connect', onclick: async () => { rem.live[s.id] = { state: 'run', msg: 'Connecting…' }; draw(); await act('/api/servers/connect', { id: s.id, trust: true }); } }));
        wrap.append(box);
      }
    });
    wrap.append(el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Add a server', onclick: () => form() }), el('button', { class: 'btn', text: 'Close', onclick: m.close })));
  };
  const form = (s = {}) => {
    const name = el('input', { value: s.name || '', placeholder: 'My dev box' }), host = el('input', { value: s.host || '', placeholder: 'user@server.example.com', spellcheck: 'false' }),
      port = el('input', { value: s.port || 22, inputmode: 'numeric' }), key = el('input', { value: s.identity || '', placeholder: 'Optional: path to a private key (leave empty to use ssh-agent / default keys)', spellcheck: 'false' }),
      folder = el('input', { value: s.folder || '~', placeholder: '~/projects/my-app', spellcheck: 'false' }), send = el('input', { type: 'checkbox' }); send.checked = !!s.sendProviders;
    const msg = el('div', { class: 'srverr', hidden: true });
    wrap.innerHTML = '';
    wrap.append(el('h2', { text: s.id ? 'Edit server' : 'Add a server', style: 'margin:0 0 8px' }),
      field('Name', name), el('div', { class: 'two' }, field('Server', host), field('SSH port', port)), field('Key file', key), field('Folder on the server', folder, 'The agent works inside this folder. It must already exist on the server.'),
      el('label', { class: 'chk' }, send, el('span', { text: 'Copy my AI providers (including API keys) to the server' })), el('small', { class: 'lead', text: 'Stored in a private file on the server, only so you do not have to set them up again there.' }), msg,
      el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Save', onclick: async () => { try { await api('/api/servers/save', { id: s.id, name: name.value, host: host.value, port: port.value, identity: key.value, folder: folder.value, sendProviders: send.checked }); draw(); } catch (e) { msg.hidden = false; msg.textContent = e.message; } } }), el('button', { class: 'btn', text: 'Back', onclick: draw })));
    host.focus();
  };
  rem.redraw = () => { if (document.body.contains(wrap)) { if (!wrap.querySelector('input')) draw(); } else rem.redraw = null; };
  draw();
}
/* ---- website preview ---- */
const pv = { open: false, cur: null, w: '100%' };
const pvBody = () => $('#pv-body');
function pvShow(info) {
  pv.cur = info; const body = pvBody(); body.innerHTML = '';
  const f = el('iframe', { src: info.url, title: 'Preview', sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads' });
  f.style.width = pv.w; body.append(f);
  $('#pv-addr').value = info.kind === 'port' ? 'localhost:' + info.port : (info.dir === '.' ? '' : info.dir + '/') + info.entry;
}
function pvEmpty(msg, ports) {
  pv.cur = null; const body = pvBody(); body.innerHTML = '';
  const box = el('div', { class: 'pvempty' }, el('b', { text: 'Nothing to preview yet' }), el('div', { text: msg || 'Ask the agent to build a page, or type a dev-server port (like 5173) above.' }));
  (ports || []).forEach(p => box.append(el('button', { class: 'btn', text: 'localhost:' + p, onclick: () => pvOpen({ kind: 'port', port: p }) })));
  box.append(el('div', {}, el('button', { class: 'btn', text: 'Check again', onclick: () => pvAuto() })));
  body.append(box);
}
async function pvOpen(req) { try { pvShow(await api('/api/preview/open', req)); } catch (e) { pvEmpty(e.message); } }
async function pvAuto() {
  try {
    const d = await api('/api/preview/detect', {});
    if (d.entry) return pvOpen({ kind: 'static', path: d.entry.includes('/') ? d.entry.slice(0, d.entry.lastIndexOf('/')) : '.' });
    if (d.ports && d.ports.length === 1) return pvOpen({ kind: 'port', port: d.ports[0] });
    pvEmpty(d.ports && d.ports.length ? 'Pick the dev server to show:' : '', d.ports);
  } catch (e) { pvEmpty(e.message); }
}
function pvToggle(force) {
  pv.open = force === undefined ? !pv.open : force;
  $('#preview').hidden = !pv.open; $('#app').classList.toggle('pv', pv.open); $('#btn-preview').classList.toggle('on', pv.open);
  if (pv.open) { $('#btn-preview').classList.remove('hint'); if (!pv.cur) pvAuto(); } else { pvBody().innerHTML = ''; pv.cur = null; }
}
function pvReload() { const f = pvBody().querySelector('iframe'); if (f && pv.cur) f.src = pv.cur.url; }
function pvAfterRun() {
  if (pv.open && pv.cur && pv.cur.kind === 'static') pvReload();
  else if (pv.open && !pv.cur) pvAuto();
  else if (!pv.open && st.changes.some(f => /\.(html?|css|jsx?|tsx?|vue|svelte)$/i.test(f.path))) $('#btn-preview').classList.add('hint');
}
function initPreview() {
  $('#btn-preview').onclick = () => pvToggle();
  $('#pv-close').onclick = () => pvToggle(false);
  $('#pv-reload').onclick = () => (pv.cur ? pvReload() : pvAuto());
  $('#pv-ext').onclick = () => { if (pv.cur) window.open(pv.cur.url, '_blank'); };
  $('#pv-dev').onclick = e => { const b = e.target.closest('button'); if (!b) return; pv.w = b.dataset.w; [...$('#pv-dev').children].forEach(x => x.classList.toggle('on', x === b)); const f = pvBody().querySelector('iframe'); if (f) f.style.width = pv.w; };
  $('#pv-addr').onkeydown = e => {
    if (e.key !== 'Enter') return; const v = e.target.value.trim(); if (!v) return pvAuto();
    const m = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)?:?(\d{2,5})(?:\/.*)?$/.exec(v);
    if (m) pvOpen({ kind: 'port', port: Number(m[1]) }); else pvOpen({ kind: 'static', path: v });
  };
  document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'v') { e.preventDefault(); pvToggle(); } });
}
async function refreshChanges() {
  try { st.changes = (await api('/api/changes')).files; } catch { st.changes = []; }
  pvAfterRun();
  const box = $('#changes'); box.innerHTML = '';
  if (!st.changes.length) return;
  // The bar can be closed; it comes back by itself when the agent changes more files (or with /changes).
  const sig = st.chatId + '|' + st.changes.map(f => f.path + ':' + ((f.diff || '').length)).join(',');
  if (st.dismissedChanges === sig) return;
  box.append(el('div', { class: 'chbar' }, el('span', { text: st.changes.length + (st.changes.length === 1 ? ' file changed' : ' files changed') }), el('span', { class: 'spacer' }), el('button', { class: 'btn', text: 'Review', onclick: openChanges }), el('button', { class: 'chx', title: 'Hide (type /changes to bring it back)', 'aria-label': 'Hide', text: '×', onclick: () => { st.dismissedChanges = sig; box.innerHTML = ''; } })));
}
function openChanges() {
  const list = el('div', { class: 'chlist' });
  const m = modal(true, el('div', { class: 'mcol' }, el('h2', { text: 'Files changed in this chat', style: 'margin:0 0 4px' }), el('p', { class: 'lead', text: 'Undo puts a file back the way it was before the agent first touched it.' }), list));
  const draw = () => {
    list.innerHTML = '';
    if (!st.changes.length) { list.append(el('div', { class: 'empty-chats', text: 'No changes left.' })); return; }
    st.changes.forEach(f => list.append(el('details', { class: 'chfile', open: st.changes.length === 1 },
      el('summary', {}, el('b', { text: f.path }), f.created ? el('span', { class: 'tag ok', text: 'new' }) : null, f.deleted ? el('span', { class: 'tag', text: 'deleted' }) : null, el('span', { class: 'spacer' }), el('button', { class: 'btn danger', text: 'Undo', onclick: async e => { e.preventDefault(); e.stopPropagation(); if (await act('/api/undo-file', { path: f.path })) { await refreshChanges(); draw(); } } })),
      diffBox(f.diff))));
  };
  m.box.style.width = 'min(780px, 94vw)'; draw();
  const all = el('button', { class: 'btn danger', text: 'Undo all', onclick: async () => { if (!confirm('Undo every file change from this chat?')) return; for (const f of [...st.changes]) await act('/api/undo-file', { path: f.path }); await refreshChanges(); draw(); } });
  m.box.firstChild.append(el('div', { class: 'actions' }, all, el('button', { class: 'btn', text: 'Close', onclick: m.close })));
}
async function openCheckpoints(focusId) {
  const list = el('div', { class: 'cplist' });
  const m = modal(true, el('div', { class: 'mcol' }, el('h2', { text: 'Checkpoints', style: 'margin:0 0 4px' }), el('p', { class: 'lead', id: 'cplead', text: 'Snapshots of your project that never touch your Git branch. Restoring one puts every file back, and saves your current state first so you can undo the restore.' }), list));
  m.box.style.width = 'min(640px, 94vw)';
  async function draw() {
    list.innerHTML = '';
    let d; try { d = await api('/api/checkpoints'); } catch (e) { toast(e.message); return; }
    if (!d.available) { list.append(el('div', { class: 'empty-chats', text: 'This folder is not inside a Git repository, or Git is not installed. Checkpoints need Git (run “git init” in the folder to start).' })); return; }
    list.append(el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 'lbl', text: 'Save a checkpoint now' }), el('div', { class: 'desc', text: d.branch ? 'On branch ' + d.branch : '' })),
      el('button', { class: 'btn primary', text: 'Save checkpoint', onclick: async () => { const r = await act('/api/checkpoints/save', { label: 'Manual checkpoint' }); if (r) { toast(r.saved ? 'Checkpoint saved' : 'Nothing has changed since the last checkpoint'); draw(); } } })));
    if (!d.list.length) list.append(el('div', { class: 'empty-chats', text: 'No checkpoints yet. One is saved automatically before the agent edits anything.' }));
    d.list.forEach(c => list.append(el('div', { class: 'row' + (c.id === focusId ? ' hl' : '') }, el('div', { class: 'grow' }, el('div', { class: 'lbl', text: c.label || 'Checkpoint' }), el('div', { class: 'desc', text: new Date(c.time).toLocaleString() })),
      el('button', { class: 'btn', text: 'Restore…', onclick: () => preview(c) }))));
  }
  async function preview(c) {
    const r = await act('/api/checkpoints/preview', { id: c.id }); if (!r) return;
    list.innerHTML = '';
    const names = { A: 'will be removed (created since)', M: 'will be put back', D: 'will be recreated' };
    list.append(el('h3', { text: 'Restore “' + (c.label || 'checkpoint') + '”?', style: 'margin:0 0 6px' }));
    if (!r.changes.length) list.append(el('p', { class: 'lead', text: 'Nothing differs from this checkpoint. There is nothing to restore.' }));
    else list.append(el('div', { class: 'chlist' }, ...r.changes.slice(0, 200).map(x => el('div', { class: 'call' }, el('span', { class: 'tag' + (x.status === 'A' ? '' : ' ok'), text: x.status === 'A' ? 'remove' : x.status === 'D' ? 'recreate' : 'restore' }), el('span', { class: 'lb', text: x.path })))), r.changes.length > 200 ? el('p', { class: 'desc', text: '… and ' + (r.changes.length - 200) + ' more' }) : null);
    list.append(el('div', { class: 'actions' }, el('button', { class: 'btn', text: 'Back', onclick: draw }),
      r.changes.length ? el('button', { class: 'btn danger', text: 'Restore ' + r.changes.length + ' file' + (r.changes.length === 1 ? '' : 's'), onclick: async () => { const x = await act('/api/checkpoints/restore', { id: c.id }); if (x) { toast('Restored'); refreshChanges(); m.close(); } } }) : null));
  }
  draw();
}
function openShortcuts() {
  const rows = [['Enter', 'Send'], ['Shift + Enter', 'New line'], ['Esc', 'Stop the agent / close a window'], ['/', 'Commands'], ['@', 'Mention a file'], ['Ctrl + K', 'Search chats'], ['Ctrl + N', 'New chat'], ['Ctrl + B', 'Show / hide the sidebar'], ['Ctrl + ,', 'Settings'], ['Ctrl + /', 'This list']];
  const m = modal(true, el('div', { class: 'mcol' }, el('h2', { text: 'Keyboard shortcuts', style: 'margin:0 0 10px' }), el('div', { class: 'kbds' }, ...rows.map(([k, d]) => el('div', { class: 'kr' }, el('kbd', { text: k }), el('span', { text: d })))), el('div', { class: 'actions' }, el('button', { class: 'btn', text: 'Close', onclick: () => m.close() }))));
}
let workingEl = null;
const nearBottom = () => { const s = $('#scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 120; };
const toBottom = () => { const s = $('#scroll'); s.scrollTop = s.scrollHeight; };
function renderWorking() {
  if (workingEl) workingEl.remove(); workingEl = null;
  renderActions();
  if (st.running && !st.items.some(i => i.status === 'pending' || (i.kind === 'question' && i.answer == null))) {
    workingEl = el('div', { class: 'working' }, 'Working', el('span', { class: 'dots' }, el('span', { text: '.' }), el('span', { text: '.' }), el('span', { text: '.' }))); col().append(workingEl);
  }
}
let heroTyped = false;
const PROMPTS = [['Explain this project', 'A tour of the structure and entry points'], ['Find bugs in this code', 'Read it like a reviewer and list problems'], ['Write tests for this folder', 'Cover what is untested, run them'], ['Summarize recent changes', 'What changed lately and why it matters']];
function renderHero() {
  const c = col(); c.innerHTML = '';
  const noProv = !st.cfg.providers.length, name = st.rootName || 'this folder';
  const h1 = el('h1', {}), cursor = el('i', { class: 'caret' });
  const full = ['What are we building in ', name, '?'];
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const paint = n => { h1.innerHTML = ''; const txt = full.join(''); const k = Math.min(n, txt.length); const pre = full[0].length; h1.append(document.createTextNode(txt.slice(0, Math.min(k, pre))), ...(k > pre ? [el('b', { text: txt.slice(pre, Math.min(k, pre + name.length)) })] : []), document.createTextNode(k > pre + name.length ? txt.slice(pre + name.length, k) : ''), cursor); };
  if (heroTyped || reduce) paint(99); else { heroTyped = true; let n = 0; paint(0); const t = setInterval(() => { if (!h1.isConnected) return clearInterval(t); paint(++n); if (n >= full.join('').length) clearInterval(t); }, 32); }
  c.append(el('div', { class: 'hero' }, el('img', { src: '/icon.png', alt: '' }), h1,
    el('div', { class: 'sub', text: noProv ? 'Connect an AI provider and you can start.' : 'Describe a task, or start from one of these.' }),
    noProv ? el('button', { class: 'btn primary', text: 'Add an AI provider', onclick: () => openSettings('providers', true) })
      : el('div', { class: 'prompts' }, ...PROMPTS.map(([t, d]) => el('button', { class: 'prompt', onclick: () => { $('#input').value = t; $('#input').focus(); autosize(); } }, el('b', { text: t }), el('span', { text: d }))))));
}
function renderMessages() {
  const c = col(); c.innerHTML = ''; workingEl = null;
  $('main').classList.toggle('empty', !st.items.length);
  if (!st.items.length) renderHero(); else st.items.forEach(it => c.append(renderItem(it)));
  renderWorking(); toBottom();
}
function appendItem(it) {
  const stick = nearBottom() || it.kind === 'user';
  if (st.items.length === 1 && col().querySelector('.hero')) { col().innerHTML = ''; $('main').classList.remove('empty'); }
  document.querySelectorAll('.retrybar').forEach(x => x.remove()); const n = renderItem(it); n.classList.add('enter'); if (workingEl) col().insertBefore(n, workingEl); else col().append(n);
  renderWorking(); if (stick) toBottom();
}
function patchItem(id, patch) {
  const it = st.items.find(i => i.id === id); if (!it) return;
  const stick = nearBottom(); Object.assign(it, patch);
  const old = col().querySelector(`[data-id="${id}"]`);
  // A thought that is still streaming is updated in place: replacing the whole element restarted the spinner (the blink)
  // and reset scroll positions, which made the page jump while you were scrolling.
  if (old && it.kind === 'thought' && it.live && patch.live !== false && patch.text !== undefined) {
    const box = old.querySelector('.thought');
    if (box) { const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 24; box.textContent = it.text; if (atEnd) box.scrollTop = box.scrollHeight; if (stick) toBottom(); return; }
  }
  if (old) { const open = old.open; const n = renderItem(it); if (open && patch.live !== false) n.open = true; old.replaceWith(n); }
  renderWorking(); document.querySelectorAll('.callwrap.live .out').forEach(p => { p.scrollTop = p.scrollHeight; }); if (stick && (it.live || it.kind === 'tools')) toBottom();
}

/* --------------------------- chrome / header --------------------------- */
const activeProv = () => st.cfg.providers[st.cfg.active] || null;
const fmtTok = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(n >= 1e4 ? 0 : 1) + 'k' : String(n));
function renderHeader() {
  const first = st.items.find(i => i.kind === 'user');
  const meta = st.chats.find(c => c.id === st.chatId);
  $('#title').textContent = meta ? meta.title : first ? first.text.replace(/\s+/g, ' ').slice(0, 48) : 'New chat';
  const f = $('#btn-folder'); f.textContent = st.rootName || 'Choose folder'; f.title = st.root + '\nClick to change folder';
  const rt = $('#remtag'); if (st.remote) { if (!rt) $('#title').after(el('span', { class: 'remtag', id: 'remtag', text: '● ' + st.remote })); else rt.textContent = '● ' + st.remote; document.title = 'LiteCode — ' + st.remote; $('#btn-servers').hidden = true; }
  const t = st.tokens, s = $('#stats'); s.innerHTML = '';
  if (st.running) s.append(el('span', { class: 'spin' }));
  if (t.in + t.out) s.append(el('span', { text: fmtTok(t.in + t.out), title: `${t.in.toLocaleString()} sent · ${t.out.toLocaleString()} received` }));
  if (t.cost > 0) s.append(el('span', { text: '·' }), el('span', { text: '$' + t.cost.toFixed(t.cost < 1 ? 3 : 2) }));
  document.title = (first ? first.text.slice(0, 30) + ' – ' : '') + 'LiteCode';
}
function renderChats() {
  const box = $('#chats'); box.innerHTML = '';
  if (!st.chats.length) return box.append(el('div', { class: 'empty-chats', text: 'Your chats appear here.' }));
  const row = c => {
    const title = el('span', { text: c.title, title: c.title });
    const rename = () => {
      const inp = el('input', { class: 'renamer', type: 'text', value: c.title, maxlength: '80' });
      let finished = false;
      const done = save => { if (finished) return; finished = true; const v = inp.value.trim(); if (inp.isConnected) inp.replaceWith(title); if (save && v !== c.title) act('/api/chats/rename', { id: c.id, title: v }); };
      inp.onkeydown = e => { if (e.key === 'Enter') done(true); else if (e.key === 'Escape') done(false); e.stopPropagation(); };
      inp.onblur = () => done(true); inp.onclick = e => e.stopPropagation();
      title.replaceWith(inp); inp.focus(); inp.select();
    };
    const more = el('button', { class: 'x', title: 'More', text: '⋯', onclick: e => { e.stopPropagation(); popup(e.currentTarget, [
      { label: 'Rename', run: rename }, { label: c.pinned ? 'Unpin' : 'Pin to top', run: () => act('/api/chats/pin', { id: c.id, pinned: !c.pinned }) },
      { label: 'Fork (copy this chat)', run: () => act('/api/chats/fork', { id: c.id }) }, { sep: true },
      { label: 'Delete', run: () => { if (confirm('Delete this chat?')) act('/api/chats/delete', { id: c.id }); } }], { up: false, align: 'right' }); } });
    return el('div', { class: 'chat' + (c.id === st.chatId ? ' on' : '') + (c.pinned ? ' pinned' : ''), onclick: () => { if (c.id !== st.chatId) act('/api/chats/open', { id: c.id }); }, ondblclick: rename },
      c.pinned ? el('i', { class: 'pin', title: 'Pinned' }) : null, title, more);
  };
  const pinned = st.chats.filter(c => c.pinned), rest = st.chats.filter(c => !c.pinned);
  pinned.forEach(c => box.append(row(c)));
  if (pinned.length && rest.length) box.append(el('div', { class: 'chdiv' }));
  rest.forEach(c => box.append(row(c)));
}
function renderComposer() {
  const m = MODES.find(x => x[0] === st.cfg.mode) || MODES[0], e = EFFORTS.find(x => x[0] === st.cfg.effort) || EFFORTS[0], p = activeProv();
  $('#pill-mode span').textContent = m[1]; $('#pill-effort').title = 'Thinking: ' + e[1]; $('#pill-model span').textContent = p ? p.model : 'No provider';
  $('#capsule').classList.toggle('run', !!st.running);
  input.placeholder = st.running ? 'Type to queue a message for when this is done…' : 'Ask anything, / for commands, @ for context…';
  const s = $('#send'); s.innerHTML = st.running ? ICON.stop : ICON.send; s.classList.toggle('stop', st.running); s.title = st.running ? 'Stop (Esc)' : 'Send (Enter)'; s.disabled = false;
  const w = $('#warn'); w.innerHTML = '';
  if (!p) w.append(el('div', { class: 'warnbar' }, el('span', { text: 'Add an AI provider to get started.' }), el('span', { class: 'spacer' }), el('button', { class: 'btn primary', text: 'Add provider', onclick: () => openSettings('providers', true) })));
  else if (!p.hasKey && !/localhost|127\.0\.0\.1/.test(p.baseUrl) && !st.cfg.keyFromEnv) w.append(el('div', { class: 'warnbar' }, el('span', { text: `No API key saved for ${p.name}.` }), el('span', { class: 'spacer' }), el('button', { class: 'btn', text: 'Add key', onclick: () => openSettings('providers') })));
}
function renderAll() { applyTheme(); renderHeader(); renderChats(); renderComposer(); renderMessages(); }

/* ------------------------------ composer ------------------------------ */
const input = $('#input');
function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, $('#composer').classList.contains('big') ? 360 : 220) + 'px'; }
const allCommands = () => [...COMMANDS, ...(st.commands || []).filter(c => !COMMANDS.some(b => b[0] === '/' + c.name)).map(c => ['/' + c.name, c.description || 'Custom command', arg => sendText(expandCmd(c, arg))])];
const expandCmd = (c, a) => (c.body.includes('$ARGUMENTS') ? c.body.split('$ARGUMENTS').join(a || '') : c.body + (a ? '\n\n' + a : ''));
async function sendText(text) { await act(st.running ? '/api/queue' : '/api/send', { text, files: [] }); }
const COMMANDS = [
  ['/new', 'Start a new chat', () => act('/api/chats/new')], ['/undo', "Undo the agent's last file change", () => act('/api/undo').then(refreshChanges)], ['/redo', 'Redo the change you just undid', () => act('/api/redo').then(refreshChanges)],
  ['/window', 'Open another window to work on a second chat at the same time', () => act('/api/new-window')],
  ['/share', 'Save this chat as a web page you can send', () => act('/api/export-html').then(r => r && toast('Saved ' + r.path))],
  ['/compact', 'Summarize the chat to save tokens', () => act('/api/compact')], ['/export', 'Save this chat as Markdown', arg => act('/api/export', { name: arg }).then(r => r && toast('Saved ' + r.path))],
  ['/folder', 'Change the working folder', () => openFolderPicker()], ['/settings', 'Open settings', () => openSettings()],
  ['/theme', 'Toggle light / dark', () => act('/api/cfg', { patch: { appearance: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' } })],
];
/* attachments: uploaded into <folder>/.litecode/uploads, then referenced in the message */
let attached = [];
const fmtSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
function renderFiles() {
  const box = $('#files'); box.innerHTML = '';
  attached.forEach((f, i) => box.append(el('div', { class: 'fchip' + (f.up ? ' up' : '') }, el('span', { class: 'n', text: f.name, title: f.name }), el('span', { class: 'z', text: f.up ? 'uploading…' : fmtSize(f.size) }), el('button', { class: 'x', title: 'Remove', text: '×', onclick: () => { attached.splice(i, 1); renderFiles(); } }))));
}
async function addFiles(list) {
  for (const file of [...list]) {
    if (attached.length >= 10) { toast('Up to 10 files per message'); break; }
    if (file.size > 500 * 1048576) { toast(file.name + ' is over 500 MB'); continue; }
    const f = { name: file.name, size: file.size, up: true }; attached.push(f); renderFiles();
    try {
      const r = await fetch('/api/upload?name=' + encodeURIComponent(file.name), { method: 'POST', headers: { 'x-lc': '1' }, body: file });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Upload failed');
      Object.assign(f, j, { up: false });
    } catch (e) { toast(file.name + ': ' + e.message); attached = attached.filter(x => x !== f); }
    renderFiles();
  }
  input.focus();
}
$('#btn-attach').addEventListener('click', () => $('#filepick').click());
$('#filepick').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
$('#btn-expand').addEventListener('click', () => { const b = $('#composer').classList.toggle('big'); $('#btn-expand').classList.toggle('on', b); autosize(); input.focus(); });
input.addEventListener('paste', e => { const fs = [...(e.clipboardData ? e.clipboardData.files : [])]; if (fs.length) { e.preventDefault(); addFiles(fs); } });
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
document.addEventListener('dragenter', e => { if (hasFiles(e)) { dragDepth++; document.body.classList.add('dragging'); } });
document.addEventListener('dragleave', e => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging'); addFiles(e.dataTransfer.files); });
async function send(fromEnter) {
  if (st.running && !fromEnter) return act('/api/stop');
  const text = input.value.trim(); if (!text && !attached.length) return;
  if (attached.some(f => f.up)) return toast('Still uploading…');
  const m = !attached.length && /^(\/\w+)\s*(.*)$/.exec(text);
  if (m) { const c = allCommands().find(x => x[0] === m[1]); if (c) { input.value = ''; autosize(); hideSuggest(); return c[2](m[2]); } }
  input.value = ''; autosize(); hideSuggest();
  const files = attached.map(({ name, path, size }) => ({ name, path, size })); attached = []; renderFiles();
  const r = await act(st.running ? '/api/queue' : '/api/send', { text, files }); if (!r) { input.value = text; attached = files; renderFiles(); autosize(); }
}
let sugg = { items: [], sel: 0, kind: '' };
function hideSuggest() { $('#suggest').innerHTML = ''; sugg = { items: [], sel: 0, kind: '' }; }
function showSuggest(items, kind) {
  const box = $('#suggest'); box.innerHTML = ''; sugg = { items, sel: 0, kind };
  if (!items.length) return;
  const pop = el('div', { class: 'pop' }); box.append(pop);
  items.forEach((it, i) => pop.append(el('button', { class: 'it' + (i === 0 ? ' sel' : ''), onmousedown: e => { e.preventDefault(); sugg.sel = i; acceptSuggest(); } }, el('span', { text: it.label }), it.desc ? el('span', { class: 'd', text: it.desc }) : null)));
}
function acceptSuggest() {
  const it = sugg.items[sugg.sel]; if (!it) return;
  if (sugg.kind === 'cmd') { input.value = it.label + ' '; } else { input.value = input.value.replace(/@[^\s@]*$/, '@' + it.label + ' '); }
  hideSuggest(); input.focus(); autosize();
}
let fileTimer;
input.addEventListener('input', () => {
  autosize(); const v = input.value;
  if (/^\/\w*$/.test(v)) return showSuggest(allCommands().filter(c => c[0].startsWith(v)).map(c => ({ label: c[0], desc: c[1] })), 'cmd');
  const m = /@([^\s@]*)$/.exec(v);
  if (m) { clearTimeout(fileTimer); fileTimer = setTimeout(async () => { const r = await act('/api/files', { q: m[1] }); if (r && /@([^\s@]*)$/.test(input.value)) showSuggest(r.files.map(f => ({ label: f })), 'file'); }, 120); return; }
  hideSuggest();
});
input.addEventListener('keydown', e => {
  if (sugg.items.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sugg.sel = (sugg.sel + (e.key === 'ArrowDown' ? 1 : sugg.items.length - 1)) % sugg.items.length; [...$('#suggest').querySelectorAll('.it')].forEach((b, i) => b.classList.toggle('sel', i === sugg.sel)); return; }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && sugg.kind === 'file')) { e.preventDefault(); return acceptSuggest(); }
    if (e.key === 'Escape') { hideSuggest(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(true); }
});
$('#send').addEventListener('click', () => send(false));

$('#pill-mode').addEventListener('click', e => popup(e.currentTarget, MODES.map(([k, l, d]) => ({ label: l, desc: d.split(' (')[0].slice(0, 28), checked: st.cfg.mode === k, run: () => act('/api/cfg', { patch: { mode: k } }) }))));
$('#pill-effort').addEventListener('click', e => popup(e.currentTarget, [{ header: 'Thinking' }, ...EFFORTS.map(([k, l, d]) => ({ label: l, desc: d, checked: st.cfg.effort === k, run: () => act('/api/cfg', { patch: { effort: k } }) }))]));
$('#pill-model').addEventListener('click', async e => {
  const a = e.currentTarget;
  popup(a, [{ header: 'Providers' }, ...st.cfg.providers.map((p, i) => ({ label: p.name, desc: p.model, checked: i === st.cfg.active, run: () => act('/api/cfg', { patch: { active: i } }) })), { sep: true },
    { label: 'Choose a model…', run: () => chooseModel(a) }, { label: 'Add provider…', run: () => openSettings('providers', true) }]);
});
async function chooseModel(anchor) {
  const p = activeProv(); if (!p) return openSettings('providers', true);
  toast('Loading ' + p.name + ' models…');
  const r = await act('/api/providers/models', { index: st.cfg.active });
  const ids = r && r.ok ? r.models : []; if (r && !r.ok) toast('Could not load the list: ' + r.error);
  popup(anchor, [{ header: 'Models · ' + p.name }, ...ids.map(m => ({ label: m, checked: m === p.model, run: () => act('/api/model', { model: m }) })), { sep: ids.length > 0 }, { label: 'Type a model name…', run: () => { const v = prompt('Model name', p.model); if (v && v.trim()) act('/api/model', { model: v.trim() }); } }]);
}
$('#capsule .spark').addEventListener('click', e => popup(e.currentTarget, [
  { label: 'New chat', desc: 'Ctrl+N', run: () => act('/api/chats/new') }, { label: 'Undo last file change', run: () => act('/api/undo') }, { label: 'Compact conversation', run: () => act('/api/compact') },
  { label: 'Export chat as Markdown', run: () => act('/api/export', {}).then(r => r && toast('Saved ' + r.path)) }, { sep: true },
  { label: 'Change folder…', run: () => openFolderPicker() }, { label: 'Settings', desc: 'Ctrl+,', run: () => openSettings() }, { label: 'Checkpoints…', run: () => openCheckpoints() }, { label: 'Keyboard shortcuts', desc: 'Ctrl+/', run: () => openShortcuts() }]));
const toggleSidebar = () => act('/api/cfg', { patch: { sidebar: st.cfg.sidebar === false } });
$('#btn-sb').addEventListener('click', toggleSidebar);
$('#btn-new').addEventListener('click', () => act('/api/chats/new'));
$('#btn-folder').addEventListener('click', () => openFolderPicker());
initPreview(); $('#btn-servers').onclick = () => openServers();
$('#btn-settings').addEventListener('click', () => openSettings());
$('#btn-settings2').addEventListener('click', () => openSettings());
document.addEventListener('keydown', e => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key === 'b') { e.preventDefault(); toggleSidebar(); }
  else if (mod && e.key === ',') { e.preventDefault(); openSettings(); }
  else if (mod && e.key === 'n') { e.preventDefault(); act('/api/chats/new'); }
  else if (mod && e.key === '/') { e.preventDefault(); openShortcuts(); }
  else if (mod && e.key === 'k') { e.preventDefault(); if (st.cfg.sidebar === false) toggleSidebar(); setTimeout(() => searchBox.focus(), 50); }
  else if (e.key === 'Escape' && st.running && !document.querySelector('.overlay') && !closePop) act('/api/stop');
});
document.addEventListener('click', e => { const a = e.target.closest('a[href]'); if (a && !a.href.startsWith(location.origin)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; } });

/* ------------------------------ live events ------------------------------ */
function handle(ev) {
  switch (ev.t) {
    case 'hello': { const { t, ...rest } = ev; Object.assign(st, rest); renderAll(); renderQueue(); refreshChanges(); checkUpdate(); if (st.firstRun) openWelcome(); break; }
    case 'item': st.items.push(ev.item); appendItem(ev.item); renderHeader(); break;
    case 'patch': patchItem(ev.id, ev.patch); break;
    case 'remove': { st.items = st.items.filter(i => i.id !== ev.id); const n = col().querySelector(`[data-id="${ev.id}"]`); if (n) n.remove(); break; }
    case 'chat': st.chatId = ev.chatId; st.items = ev.items; st.tokens = ev.tokens; renderMessages(); renderHeader(); renderChats(); refreshChanges(); break;
    case 'chats': st.chats = ev.chats; renderChats(); renderHeader(); break;
    case 'remote': rem.live[ev.id] = ev; if (rem.redraw) rem.redraw(); break;
    case 'queue': st.queue = ev.queue; renderQueue(); break;
    case 'tokens': st.tokens = ev.tokens; renderHeader(); break;
    case 'running': st.running = ev.running; renderWorking(); renderComposer(); renderHeader(); if (!ev.running) refreshChanges(); break;
    case 'cfg': st.cfg = ev.cfg; applyTheme(); renderComposer(); if (!st.items.length) renderHero(); if (window.__settingsRefresh) window.__settingsRefresh(); break;
    case 'root': st.commands = ev.commands || []; st.root = ev.root; st.rootName = ev.rootName; st.cfg = ev.cfg; renderHeader(); if (!st.items.length) renderHero(); break;
  }
}
const es = new EventSource('/api/events');
es.onmessage = e => { try { handle(JSON.parse(e.data)); } catch (err) { console.error(err); } };
es.onerror = () => { $('#stats').textContent = 'Reconnecting…'; };

/* --------------------- chat search, updates, shortcuts --------------------- */
let searchTimer;
const searchBox = $('#chat-search');
searchBox.addEventListener('input', () => {
  clearTimeout(searchTimer); const q = searchBox.value.trim();
  if (q.length < 2) return renderChats();
  searchTimer = setTimeout(async () => {
    const r = await act('/api/chats/search', { q }); if (!r || searchBox.value.trim() !== q) return;
    const box = $('#chats'); box.innerHTML = '';
    if (!r.results.length) return box.append(el('div', { class: 'empty-chats', text: 'No chats match.' }));
    r.results.forEach(c => box.append(el('div', { class: 'chat found' + (c.id === st.chatId ? ' on' : ''), onclick: () => { searchBox.value = ''; if (c.id !== st.chatId) act('/api/chats/open', { id: c.id }); else renderChats(); } }, el('div', { class: 'ft' }, el('span', { text: c.title }), el('small', { text: c.snippet })))));
  }, 200);
});
searchBox.addEventListener('keydown', e => { if (e.key === 'Escape') { searchBox.value = ''; renderChats(); searchBox.blur(); } });
async function checkUpdate() {
  try {
    const u = await api('/api/update'); const b = $('#btn-update');
    if (u && u.enabled && u.newer) { b.hidden = false; b.textContent = '⬆ Update available · v' + u.latest; b.title = 'You have v' + u.current + '. Click to open the download page.'; b.onclick = () => window.open(u.url || '#', '_blank', 'noopener'); }
  } catch {}
}

/* ------------------------------ folder picker ------------------------------ */
function modal(small, ...kids) {
  const layer = $('#layer'), ov = el('div', { class: 'overlay', onmousedown: e => { if (e.target === ov) close(); } });
  const box = el('div', { class: 'modal' + (small ? ' small' : '') }, ...kids); ov.append(box); layer.append(ov);
  const key = e => { if (e.key === 'Escape' && !closePop) { close(); } };
  document.addEventListener('keydown', key);
  function close() { ov.remove(); document.removeEventListener('keydown', key); if (box.__onclose) box.__onclose(); }
  return { box, close };
}
function openFolderPicker({ title = 'Choose a folder', onPick, startAt } = {}) {
  const list = el('div', { class: 'flist' }), pathEl = el('div', { class: 'path' });
  const up = el('button', { class: 'btn', text: '↑ Up' }), use = el('button', { class: 'btn primary', text: 'Use this folder' });
  const m = modal(true, el('h2', { text: title, style: 'margin:0 0 8px' }),
    st.cfg.recent && st.cfg.recent.length && !onPick ? el('div', {}, el('div', { class: 'desc', style: 'color:var(--muted);font-size:13px', text: 'Recent' }), el('div', { class: 'flist' }, ...st.cfg.recent.map(r => el('button', { text: r, onclick: () => choose(r) })))) : null,
    pathEl, el('div', { class: 'actions', style: 'margin:0' }, up, use), list);
  let cur = '';
  async function go(p) {
    const r = await act('/api/fs', { path: p }); if (!r) return; cur = r.path; pathEl.textContent = r.path || 'This computer';
    up.disabled = r.parent === null; up.onclick = () => go(r.parent || ''); use.disabled = !r.path; list.innerHTML = '';
    r.dirs.forEach(d => list.append(el('button', { text: '📁 ' + d.name, onclick: () => go(d.path) })));
    if (!r.dirs.length) list.append(el('div', { class: 'empty-chats', text: 'No sub-folders' }));
  }
  async function choose(p) { if (onPick) { m.close(); onPick(p); } else { const r = await act('/api/root', { path: p }); if (r) m.close(); } }
  use.onclick = () => choose(cur);
  go(startAt || st.root || '');
}

/* ------------------------------ first run ------------------------------ */
function openWelcome() {
  const inp = el('input', { type: 'text', value: st.home });
  const go = el('button', { class: 'btn primary', text: 'Continue' });
  const m = modal(true, el('div', { style: 'text-align:center' }, el('img', { src: '/icon.png', width: 56, height: 56, style: 'border-radius:14px' }), el('h2', { text: 'Welcome to LiteCode', style: 'margin:8px 0 4px' }), el('div', { class: 'desc', style: 'color:var(--muted)', text: 'Where should LiteCode keep its data (settings, saved chats, skills)?' })),
    el('div', { class: 'field', style: 'margin-top:14px' }, inp, el('div', { class: 'hint', text: 'You can move it later in Settings → Data.' })), el('div', { class: 'actions', style: 'justify-content:flex-end' }, go));
  m.box.__onclose = () => {};
  go.onclick = async () => { const r = await act('/api/data', { path: inp.value.trim() || st.home }); if (r) { st.firstRun = false; st.home = r.home; m.close(); if (!st.cfg.providers.length) openSettings('providers', true); } };
}

/* -------------------------------- settings -------------------------------- */
const field = (label, control, hint) => el('div', { class: 'field' }, el('label', { text: label }), control, hint ? el('div', { class: 'hint', text: hint }) : null);
const row = (label, desc, control) => el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 'lbl', text: label }), desc ? el('div', { class: 'desc', text: desc }) : null), control);
const seg = (opts, value, pick) => el('div', { class: 'seg' }, ...opts.map(([k, l]) => el('button', { class: k === value ? 'on' : '', text: l, onclick: () => pick(k) })));
const sw = (on, pick) => el('button', { class: 'switch' + (on ? ' on' : ''), role: 'switch', 'aria-checked': String(!!on), onclick: () => pick(!on) });
const patch = p => act('/api/cfg', { patch: p });
const limitInput = (unit, val, save, step) => el('label', { class: 'lim' }, el('span', { text: unit }), el('input', { type: 'number', min: 0, step: String(step), value: String(val || 0), onchange: e => save(Math.max(0, +e.target.value || 0)) }));
const flash = (host, text, ok) => { let m = host.querySelector('.msgline'); if (!m) { m = el('div', { class: 'msgline' }); host.append(m); } m.className = 'msgline ' + (ok ? 'ok' : 'err'); m.textContent = text; };

function openSettings(tab = 'general', add = false) {
  if (document.querySelector('.settings-modal')) { document.querySelector('.settings-modal').closest('.overlay').remove(); }
  const S = { tab, form: false };
  const pane = el('div', { class: 'pane' }), tabs = el('div', { class: 'tabs' });
  const TABS = [['general', 'General'], ['providers', 'Providers'], ['connectors', 'Connectors'], ['skills', 'Skills'], ['plugins', 'Plugins'], ['permissions', 'Permissions'], ['appearance', 'Appearance'], ['data', 'Data & about']];
  const m = modal(false, tabs, pane); m.box.classList.add('settings-modal');
  m.box.__onclose = () => { window.__settingsRefresh = null; };
  const x = el('button', { class: 'iconbtn closex', title: 'Close (Esc)', text: '✕', onclick: m.close });
  function show(t, opts) { S.tab = t; S.form = false; tabs.innerHTML = ''; tabs.append(el('h3', { text: 'Settings' }), ...TABS.map(([k, l]) => el('button', { class: k === t ? 'on' : '', text: l, onclick: () => show(k) })), el('div', { class: 'grow' }));
    pane.innerHTML = ''; pane.append(x); (RENDER[t] || RENDER.general)(opts || {}); pane.scrollTop = 0; }
  const refresh = () => { if (!S.form) { const top = pane.scrollTop; show(S.tab); pane.scrollTop = top; } };
  window.__settingsRefresh = refresh;
  const head = (h, lead) => { pane.append(el('h2', { text: h }), el('p', { class: 'lead', text: lead || '' })); };

  const RENDER = {
    general() {
      const c = st.cfg; head('General', 'How LiteCode works while you chat.');
      pane.append(
        row('Mode', 'Build edits files and runs commands (asking first). Plan is read-only. Chat uses no tools.', seg(MODES.map(([k, l]) => [k, l]), c.mode, k => patch({ mode: k }))),
        row('Thinking level', 'How hard the model thinks (providers that support it).', seg(EFFORTS.map(([k, l]) => [k, l]), c.effort, k => patch({ effort: k }))),
        row('Auto-approve edits and commands', 'Skips the approval card for this session. Dangerous commands still ask.', sw(c.autoApprove, v => patch({ autoApprove: v }))),
        row('Simple view', 'Hide thoughts and tool lines; show only messages.', sw(c.view === 'simple', v => patch({ view: v ? 'simple' : 'full' }))),
        row('Spend limit per chat', 'The agent stops when a chat reaches this. 0 = no limit. Cost needs prices set on the provider.', el('div', { class: 'limits' }, limitInput('$', c.limit && c.limit.cost, v => patch({ limit: { cost: v, tokens: (c.limit || {}).tokens || 0 } }), 0.01), limitInput('tokens', c.limit && c.limit.tokens, v => patch({ limit: { cost: (c.limit || {}).cost || 0, tokens: v } }), 1000))),
        row('Auto-compact long chats', 'Summarizes the conversation by itself when it nears the model\'s context window, so long tasks do not fail.', sw(c.autoCompact !== false, v => patch({ autoCompact: v }))),
        row('Tidy and check edited files', 'After the agent writes a file, run your project\'s formatter (Prettier, gofmt, ruff…) if installed, and tell the agent about syntax or type errors so it fixes them.', sw(c.autoFormat !== false && c.autoChecks !== false, v => patch({ autoFormat: v, autoChecks: v }))),
        row('Automatic checkpoints', 'Saves a Git-based snapshot before the agent edits anything (needs Git). Your branch and staged files are never touched.', sw(c.autoCheckpoint !== false, v => patch({ autoCheckpoint: v }))),
        row('Check for updates', 'Looks at this project\'s GitHub releases once in a while and shows a notice when a newer version exists.', sw(c.checkUpdates !== false, v => patch({ checkUpdates: v }))),
        row('Computer control', st.platform === 'win32' ? 'Let the agent see the screen and use the mouse and keyboard (Windows).' : 'Only works on Windows; the setting is saved but has no effect here.',
          seg([['off', 'Off'], ['ask', 'Ask'], ['auto', 'Auto']], c.desktop || 'off', k => patch({ desktop: k }))),
        el('p', { class: 'lead', style: 'margin-top:16px', text: 'Tip: an AGENTS.md file in your project folder is read as project instructions (build/test commands, code style).' }));
    },
    permissions() {
      head('Permissions', 'Things the agent may do without asking. Dangerous commands always ask, whatever is saved here.');
      const rules = st.cfg.rules || [];
      const names = { bash: 'Command', files: 'Edit files', webfetch: 'Fetch site', mcp: 'Connector tool' };
      const list = el('div'); pane.append(list);
      if (!rules.length) list.append(el('div', { class: 'empty-chats', text: 'No saved rules yet. Use the “Always allow…” button on an approval card, or add one below.' }));
      rules.forEach((r, i) => list.append(el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 'lbl' }, el('span', { class: 'tag', text: names[r.tool] || r.tool }), ' ', el('code', { text: r.value }))),
        el('button', { class: 'btn danger', text: 'Remove', onclick: () => act('/api/rules/remove', { index: i }) }))));
      const kind = el('select', {}, ...Object.entries(names).map(([k, v]) => el('option', { value: k, text: v })));
      const val = el('input', { type: 'text', placeholder: 'npm test *   |   src/   |   example.com', spellcheck: 'false' });
      pane.append(el('div', { class: 'row', style: 'margin-top:14px' }, el('div', { class: 'grow' }, el('div', { class: 'lbl', text: 'Add a rule' }), el('div', { class: 'desc', text: 'Commands match exactly, or by prefix when the rule ends in *. Edit rules match a folder (ending in /) or one file.' }), el('div', { class: 'limits', style: 'margin-top:8px' }, kind, val, el('button', { class: 'btn primary', text: 'Add', onclick: async () => { if (await act('/api/rules/add', { tool: kind.value, value: val.value })) val.value = ''; } })))));
      if (rules.length) pane.append(el('div', { class: 'actions', style: 'margin-top:12px' }, el('button', { class: 'btn danger', text: 'Remove all rules', onclick: () => { if (confirm('Remove every saved rule?')) act('/api/rules/clear'); } })));
    },
    appearance() {
      const c = st.cfg; head('Appearance', 'Make it yours.');
      pane.append(row('Theme', '', seg([['dark', 'Dark'], ['light', 'Light'], ['system', 'System']], c.appearance || 'dark', k => patch({ appearance: k }))),
        row('Accent colour', '', el('div', { class: 'swatches' }, ...Object.entries(ACCENTS).map(([k, v]) => el('button', { class: 'sw' + (c.accent === k ? ' on' : ''), title: k, style: 'background:' + v, onclick: () => patch({ accent: k }) })))),
        row('Sidebar', 'The chat list on the left (Ctrl+B).', sw(c.sidebar !== false, v => patch({ sidebar: v }))));
    },
    providers(o) {
      head('Providers', 'The AI services LiteCode can talk to. Keys are stored on this computer only.');
      const list = el('div'); pane.append(list);
      st.cfg.providers.forEach((p, i) => list.append(el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 'lbl' }, p.name, ' ', i === st.cfg.active ? el('span', { class: 'tag ok', text: 'active' }) : null, ' ', p.hasKey ? null : el('span', { class: 'tag', text: 'no key' })), el('div', { class: 'desc', text: `${p.model} · ${p.baseUrl}` })),
        i === st.cfg.active ? null : el('button', { class: 'btn', text: 'Use', onclick: () => patch({ active: i }) }),
        el('button', { class: 'btn', text: 'Test', onclick: async e => { const b = e.currentTarget; b.disabled = true; b.textContent = '…'; const r = await act('/api/providers/test', { index: i }); b.disabled = false; b.textContent = 'Test'; if (r) flash(list, r.ok ? `✓ ${p.name} works (${r.reply})` : `✗ ${r.error}`, r.ok); } }),
        el('button', { class: 'btn', text: 'Edit', onclick: () => form(i) }), el('button', { class: 'btn danger', text: 'Remove', onclick: () => { if (confirm('Remove ' + p.name + '?')) act('/api/providers/remove', { index: i }); } }))));
      if (!st.cfg.providers.length) list.append(el('div', { class: 'empty-chats', text: 'No providers yet.' }));
      const holder = el('div', { style: 'margin-top:16px' }); pane.append(holder);
      const addBtn = el('button', { class: 'btn primary', text: '+ Add provider', onclick: () => form(null) }); holder.append(addBtn);
      function form(index) {
        S.form = true; holder.innerHTML = '';
        const old = index != null ? st.cfg.providers[index] : null;
        const f = { name: old ? old.name : '', type: old ? old.type : 'openai', baseUrl: old ? old.baseUrl : '', model: old ? old.model : '', apiKey: '', priceIn: old && old.priceIn != null ? old.priceIn : '', priceOut: old && old.priceOut != null ? old.priceOut : '', contextWindow: old && old.contextWindow ? old.contextWindow : '' };
        const I = (k, attrs = {}) => { const i = el('input', { type: attrs.type || 'text', placeholder: attrs.ph || '', value: f[k], autocomplete: 'off' }); i.addEventListener('input', () => (f[k] = i.value)); return i; };
        const nameI = I('name'), urlI = I('baseUrl', { ph: 'https://api.example.com/v1' }), modelI = I('model', { ph: 'model name' }), keyI = I('apiKey', { type: 'password', ph: old ? (old.hasKey ? 'Saved (leave blank to keep)' : 'Paste your API key') : 'Paste your API key' });
        const typeS = el('select', {}, ...[['openai', 'OpenAI-compatible'], ['anthropic', 'Anthropic'], ['gemini', 'Google Gemini']].map(([k, l]) => el('option', { value: k, text: l, selected: k === f.type }))); typeS.onchange = () => (f.type = typeS.value);
        const presetS = el('select', {}, el('option', { value: '', text: 'Choose a preset…' }), ...st.presets.map(p => el('option', { value: p.key, text: p.name })));
        presetS.onchange = () => { const p = st.presets.find(x => x.key === presetS.value); if (!p) return; f.name = nameI.value = p.name; f.type = typeS.value = p.type; f.baseUrl = urlI.value = p.baseUrl; f.model = modelI.value = p.model; if (p.key === 'ollama') toast('Ollama needs no API key'); };
        const browse = el('button', { class: 'btn', text: 'Browse models', onclick: async e => { const b = e.currentTarget; b.textContent = 'Loading…'; const r = await act('/api/providers/models', { index: old ? index : undefined, provider: { type: f.type, baseUrl: f.baseUrl, apiKey: f.apiKey } }); b.textContent = 'Browse models'; if (!r) return; if (!r.ok) return flash(holder, '✗ ' + r.error, false);
          popup(b, r.models.map(id => ({ label: id, checked: id === f.model, run: () => (f.model = modelI.value = id) })), { up: false }); } });
        const status = el('div');
        holder.append(el('h2', { text: old ? 'Edit ' + old.name : 'Add a provider', style: 'font-size:16px' }), old ? null : field('Preset', presetS), el('div', { class: 'two' }, field('Name', nameI), field('Type', typeS)), field('Base URL', urlI),
          field('API key', keyI, 'Stored in your LiteCode data folder. You can also use an environment variable such as OPENAI_API_KEY.'), field('Model', el('div', { style: 'display:flex;gap:8px' }, modelI, browse)),
          el('div', { class: 'two' }, field('Price per 1M input tokens (optional)', I('priceIn', { type: 'number', ph: 'e.g. 3' }), 'Used only to show a cost estimate.'), field('Price per 1M output tokens (optional)', I('priceOut', { type: 'number', ph: 'e.g. 15' }))), field('Context window in tokens (optional)', I('contextWindow', { type: 'number', ph: 'default 128000' }), 'Long chats are compacted automatically when they near this size.'), status,
          el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Save', onclick: async () => { const r = await act('/api/providers/save', { index: old ? index : undefined, provider: f }); if (r) { S.form = false; show('providers'); } } }), el('button', { class: 'btn', text: 'Cancel', onclick: () => { S.form = false; show('providers'); } })));
        nameI.focus();
      }
      if (add || o.add) form(null);
    },
    connectors() {
      head('Connectors', 'MCP servers give the agent extra tools (GitHub, databases, …). Each call asks for approval unless you switch that off.');
      const list = el('div'); pane.append(list);
      st.cfg.mcp.forEach((s, i) => {
        const save = ch => act('/api/mcp/save', { index: i, server: { ...s, ...ch } });
        list.append(el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 'lbl' }, s.name, ' ', el('span', { class: 'tag', text: s.type === 'http' ? 'remote' : 'local' })), el('div', { class: 'desc', text: s.type === 'http' ? s.url : [s.command, ...(s.args || [])].join(' ') })),
          el('label', { class: 'desc', text: 'Enabled' }), sw(s.enabled !== false, v => save({ enabled: v })), el('label', { class: 'desc', text: 'Ask first' }), sw(s.ask !== false, v => save({ ask: v })),
          el('button', { class: 'btn', text: 'Test', onclick: async e => { const b = e.currentTarget; b.disabled = true; b.textContent = 'Connecting… (up to 60 s)'; const r = await act('/api/mcp/test', { index: i }); b.disabled = false; b.textContent = 'Test'; if (r) flash(list, r.ok ? `✓ ${s.name} connected: ${r.tools.length} tools (${r.tools.slice(0, 6).join(', ')}${r.tools.length > 6 ? ', …' : ''})` : `✗ ${s.name}: ${r.error}`, r.ok); } }),
          el('button', { class: 'btn danger', text: 'Remove', onclick: () => { if (confirm('Remove ' + s.name + '?')) act('/api/mcp/remove', { index: i }); } })));
      });
      if (!st.cfg.mcp.length) list.append(el('div', { class: 'empty-chats', text: 'No connectors yet.' }));
      const holder = el('div', { style: 'margin-top:16px' }); pane.append(holder);
      holder.append(el('h2', { text: 'Add a connector', style: 'font-size:16px' }), el('div', { class: 'actions' }, ...st.connectorPresets.map(p => el('button', { class: 'btn', text: p.label, onclick: () => preset(p) })), el('button', { class: 'btn', text: 'Custom…', onclick: () => custom() })));
      function preset(p) {
        S.form = true; holder.innerHTML = ''; const t = el('input', { type: 'password', placeholder: 'Paste token', autocomplete: 'off' });
        holder.append(el('h2', { text: p.label, style: 'font-size:16px' }), el('p', { class: 'lead', text: p.hint || '' }), field('Token', t, 'Stored on this computer. Prefer a fine-grained token limited to the repos you need.'),
          el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Add and test', onclick: async e => { const b = e.currentTarget; const r = await act('/api/mcp/add-preset', { label: p.label, token: t.value }); if (!r) return; b.disabled = true; b.textContent = 'Connecting… (up to 60 s)'; const tr = await act('/api/mcp/test', { index: r.index }); S.form = false; show('connectors'); if (tr) flash(pane, tr.ok ? `✓ Connected: ${tr.tools.length} tools` : `✗ Saved, but it could not connect: ${tr.error}`, tr.ok); } }),
            el('button', { class: 'btn', text: 'Cancel', onclick: () => { S.form = false; show('connectors'); } }))); t.focus();
      }
      function custom() {
        S.form = true; holder.innerHTML = ''; const f = { name: '', type: 'http', url: '', token: '', command: '' };
        const I = (k, ph, type) => { const i = el('input', { type: type || 'text', placeholder: ph || '', autocomplete: 'off' }); i.addEventListener('input', () => (f[k] = i.value)); return i; };
        const typeS = el('select', {}, el('option', { value: 'http', text: 'Remote URL (http)' }), el('option', { value: 'stdio', text: 'Local command (stdio)' }));
        const remote = el('div', {}, field('URL', I('url', 'https://…/mcp')), field('Bearer token (optional)', I('token', '', 'password'))), local = el('div', { style: 'display:none' }, field('Command line', I('command', 'npx -y some-mcp-server'), 'Runs a program on this computer: only add servers you trust.'));
        typeS.onchange = () => { f.type = typeS.value; remote.style.display = f.type === 'http' ? '' : 'none'; local.style.display = f.type === 'http' ? 'none' : ''; };
        holder.append(el('h2', { text: 'Custom connector', style: 'font-size:16px' }), field('Name', I('name')), field('Type', typeS), remote, local,
          el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Add', onclick: async () => {
            const [command, ...args] = f.command.trim().split(/\s+/);
            const server = f.type === 'http' ? { name: f.name, type: 'http', url: f.url, headers: f.token ? { Authorization: 'Bearer ' + f.token } : {} } : { name: f.name, type: 'stdio', command, args, env: {} };
            const r = await act('/api/mcp/save', { server }); if (r) { S.form = false; show('connectors'); } } }), el('button', { class: 'btn', text: 'Cancel', onclick: () => { S.form = false; show('connectors'); } })));
      }
    },
    async skills() {
      head('Skills', 'Folders with a SKILL.md: instructions the agent loads when a task matches.');
      const r = await act('/api/skills'); if (!r || S.tab !== 'skills') return;
      pane.append(el('div', { class: 'path', text: r.dir }));
      r.skills.forEach(s => pane.append(el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 'lbl', text: s.name }), el('div', { class: 'desc', text: s.description })), sw(s.enabled, async () => { await act('/api/skills/toggle', { id: s.id }); show('skills'); }), el('button', { class: 'btn danger', text: 'Delete', onclick: async () => { if (confirm('Delete skill ' + s.name + '?')) { await act('/api/skills/delete', { name: s.name }); show('skills'); } } }))));
      if (!r.skills.length) pane.append(el('div', { class: 'empty-chats', text: 'No skills yet.' }));
      const f = { name: '', description: '', body: '' }, I = (k, ph) => { const i = el('input', { type: 'text', placeholder: ph || '' }); i.addEventListener('input', () => (f[k] = i.value)); return i; };
      const body = el('textarea', { class: 'fld', placeholder: 'Step-by-step instructions the agent should follow…' }); body.addEventListener('input', () => (f.body = body.value));
      pane.append(el('h2', { text: 'Create a skill', style: 'font-size:16px;margin-top:20px' }), el('div', { class: 'two' }, field('Name', I('name', 'lowercase-with-dashes')), field('When to use it', I('description', 'One line'))), field('Instructions', body),
        el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Save skill', onclick: async () => { if (await act('/api/skills/create', f)) show('skills'); } }), el('button', { class: 'btn', text: 'Import from a folder…', onclick: () => openFolderPicker({ title: 'Choose the skill folder (contains SKILL.md)', onPick: async p => { if (await act('/api/skills/import', { path: p })) show('skills'); } }) })));
    },
    async plugins() {
      head('Plugins', 'Bundles of skills and connectors. A plugin’s connectors start programs, so they stay off until you enable them.');
      const r = await act('/api/plugins'); if (!r || S.tab !== 'plugins') return;
      pane.append(el('div', { class: 'path', text: r.dir }));
      r.plugins.forEach(p => pane.append(el('div', { class: 'row', style: 'flex-wrap:wrap' }, el('div', { class: 'grow' }, el('div', { class: 'lbl', text: p.name + (p.version ? ' ' + p.version : '') }), el('div', { class: 'desc', text: `${p.skills} skills, ${p.servers.length} connectors. ${p.description}` })),
        sw(p.enabled, async () => { await act('/api/plugins/toggle', { name: p.name }); show('plugins'); }), el('button', { class: 'btn danger', text: 'Remove', onclick: async () => { if (confirm('Remove plugin ' + p.name + '?')) { await act('/api/plugins/remove', { name: p.name }); show('plugins'); } } }),
        ...p.servers.map(s => el('div', { style: 'flex-basis:100%;display:flex;gap:10px;align-items:center;padding-left:14px' }, sw(s.enabled, async () => { await act('/api/plugins/toggle', { name: p.name, server: s.name }); show('plugins'); }), el('span', { class: 'desc', text: 'connector: ' + s.name }))))));
      if (!r.plugins.length) pane.append(el('div', { class: 'empty-chats', text: 'No plugins installed.' }));
      pane.append(el('div', { class: 'actions', style: 'margin-top:16px' }, el('button', { class: 'btn primary', text: 'Install from a folder…', onclick: () => openFolderPicker({ title: 'Choose the plugin folder', onPick: async p => { if (await act('/api/plugins/install', { path: p })) show('plugins'); } }) })));
    },
    data() {
      head('Data & about', 'Where LiteCode keeps its files.');
      pane.append(row('Data folder', st.home, el('button', { class: 'btn', text: 'Move…', onclick: () => openFolderPicker({ title: 'Move data to…', onPick: async p => { if (confirm('Copy your settings, chats and skills to\n' + p + ' ?')) { const r = await act('/api/data', { path: p }); if (r) { st.home = r.home; toast('Data folder moved. The old folder was left in place.'); show('data'); } } } }) })),
        row('Working folder', st.root, el('button', { class: 'btn', text: 'Change…', onclick: () => openFolderPicker() })),
        row('Version', 'LiteCode ' + st.version, null),
        row('Quit LiteCode', 'Closes the app and stops the background server.', el('button', { class: 'btn danger', text: 'Quit', onclick: async () => { await act('/api/quit'); window.close(); document.body.innerHTML = '<p style="padding:40px;font:16px system-ui">LiteCode has quit. You can close this window.</p>'; } })));
    },
  };
  show(tab, { add });
}
