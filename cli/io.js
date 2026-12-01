'use strict';
// Two front ends with the same small API, so the agent code does not care which one is used:
//   print(text)  write(text)  readLine(prompt) -> Promise<string|null>  cancelPrompt()  busy(label|null)  close()
//   onInterrupt(kind: 'ctrlc' | 'esc')  is set by the caller.
const readline = require('readline');
const { PassThrough } = require('stream');
const { ui, spinner } = require('./ui');

/* ---------------------------- plain line mode ---------------------------- */
function lineIo({ commands }) {
  let menuRes = null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY,
    completer: line => [line.startsWith('/') ? commands.filter(c => c.startsWith(line)) : [], line] });
  const queue = [], waiters = [];
  let closed = false, sp = null;
  const io = {
    onInterrupt: () => {}, onHotkey: () => {},
    print: t => console.log(t),
    write: t => process.stdout.write(t),
    menu: async (title, items) => {
      console.log('\n' + title); items.forEach((it, i) => console.log(`  ${i + 1}. ${strip(it)}`));
      const a = parseInt(await io.readLine('number (empty = back) > '), 10);
      return a >= 1 && a <= items.length ? a - 1 : -1;
    },
    clear() { console.log('\n— — —'); },
    toggleSidebar() {},
    readLine: (prompt) => new Promise(res => {
      if (queue.length) return res(queue.shift());
      if (closed) return res(null);
      rl.setPrompt(prompt); rl.prompt(); waiters.push(res);
    }),
    cancelPrompt: () => { while (waiters.length) waiters.shift()(''); },
    busy: label => { if (sp) { sp.stop(); sp = null; } if (label) sp = spinner(label); },
    close: () => { if (sp) sp.stop(); rl.close(); },
    setHeader() {},
  };
  rl.on('line', l => (waiters.length ? waiters.shift()(l) : queue.push(l)));
  rl.on('close', () => { closed = true; while (waiters.length) waiters.shift()(null); });
  rl.on('SIGINT', () => io.onInterrupt('ctrlc'));
  return io;
}

/* ---------------------------- full-screen mode ---------------------------- */
const padVis = (s, w) => { const v = vlen(s); return v > w ? strip(s).slice(0, w - 1) + '…' : s + ' '.repeat(w - v); };
const strip = s => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const vlen = s => strip(s).length;

/** Wrap one logical line to `width` visible columns, carrying colour codes across the breaks. */
function wrapLine(line, width) {
  line = line.replace(/\r/g, '').replace(/\t/g, '  ');
  const out = []; let cur = '', vis = 0, active = '';
  const re = /\x1b\[[0-9;]*m|[^\x1b]|\x1b/gu;
  for (const tok of line.match(re) || []) {
    if (tok.startsWith('\x1b[')) { cur += tok; active = tok === '\x1b[0m' ? '' : active + tok; continue; }
    if (vis >= width) { out.push(cur + (active ? '\x1b[0m' : '')); cur = active; vis = 0; }
    cur += tok; vis++;
  }
  out.push(cur);
  return out;
}

function tuiIo({ commands, header, sidebar, sidebarOpen, onSidebar, history = [], onHistory }) {
  const so = process.stdout, si = process.stdin;
  let sbOpen = !!sidebarOpen, menu = null, secret = false, buf = '', scroll = 0, input = '', cur = 0, label = '', waiter = null, busyLabel = null, frame = 0, timer = null, closed = false, notice = '';
  const hist = history.slice(); let hi = -1, inPaste = false, pasteBuf = '';
  let cache = { key: '', lines: [] };
  const MAXBUF = 300000;

  const wrapped = cols => {
    const key = buf.length + ':' + cols;
    if (cache.key !== key) cache = { key, lines: buf.split('\n').flatMap(l => wrapLine(l, cols)) };
    return cache.lines;
  };

  let pending = false;
  const render = () => {
    if (closed) return;
    const rows = so.rows || 24, cols = so.columns || 80, H = Math.max(1, rows - 4);
    const SW = sbOpen && cols >= 80 ? 28 : 0, tw = cols - (SW ? SW + 1 : 0);
    const lines = wrapped(tw);
    const maxScroll = Math.max(0, lines.length - H);
    if (scroll > maxScroll) scroll = maxScroll;
    const end = lines.length - scroll, start = Math.max(0, end - H);
    let view = lines.slice(start, end);
    if (menu) {
      const n = menu.items.length, room = Math.max(1, H - 4), top = Math.max(0, Math.min(menu.sel - Math.floor(room / 2), n - room));
      view = ['', ' ' + ui.bold(menu.title), ''];
      menu.items.slice(top, top + room).forEach((it, i) => view.push((top + i === menu.sel ? ui.purple(' ▸ ') : '   ') + (top + i === menu.sel ? ui.bold(it) : it)));
      view.push('', ui.dim(' ↑/↓ choose · Enter select · Esc back'));
    }
    const side = SW ? sidebar().slice(0, H) : [];
    let f = '\x1b[?25l\x1b[H';
    const hd = header();
    f += ui.purple(ui.bold('<> LiteCode')) + ui.dim('  ' + hd.slice(0, Math.max(0, cols - 14))) + '\x1b[K\r\n';
    for (let i = 0; i < H; i++) f += (SW ? padVis(side[i] || '', SW) + ui.dim('│') : '') + (view[i] || '') + '\x1b[K\r\n';
    f += ui.dim('─'.repeat(cols)) + '\r\n';
    const lab = menu ? ui.dim('menu ') : (label || ''), avail = Math.max(1, cols - vlen(lab) - 1);
    const disp = secret ? '•'.repeat(input.length) : input.replace(/\n/g, '↵');
    const s0 = Math.max(0, cur - avail + 1), shown = disp.slice(s0, s0 + avail);
    f += lab + shown + '\x1b[K\r\n';
    const left = busyLabel ? ui.purple(['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'][frame % 10]) + ' ' + ui.dim(busyLabel) : ui.dim(notice || 'Enter send · PgUp/PgDn scroll · Tab complete · /help');
    const right = ui.dim(scroll ? '↑ scrolled · End = latest' : busyLabel ? 'Esc stop' : 'Ctrl+C twice quit');
    const gap = Math.max(1, cols - vlen(left) - vlen(right));
    f += left + ' '.repeat(gap) + right + '\x1b[K';
    f += `\x1b[${H + 3};${vlen(lab) + (cur - s0) + 1}H\x1b[?25h`;
    so.write(f);
  };
  const redraw = () => { if (pending || closed) return; pending = true; setImmediate(() => { pending = false; render(); }); };

  const io = {
    onInterrupt: () => {},
    print: t => { buf += t + '\n'; if (buf.length > MAXBUF) buf = buf.slice(-MAXBUF * 0.8); redraw(); },
    write: t => { buf += t; redraw(); },
    readLine: (prompt, o = {}) => new Promise(res => { if (closed) return res(null); label = prompt; secret = !!o.secret; waiter = res; notice = ''; redraw(); }),
    menu: (title, items, sel = 0) => new Promise(res => { menu = { title, items, sel: Math.min(sel, items.length - 1), res }; redraw(); }),
    clear() { buf = ''; scroll = 0; redraw(); },
    toggleSidebar() { sbOpen = !sbOpen; if (onSidebar) onSidebar(sbOpen); redraw(); },
    onHotkey: () => {},
    cancelPrompt: () => { if (menu) { const m = menu; menu = null; m.res(-1); } if (waiter) { const w = waiter; waiter = null; w(''); } },
    busy: l => { busyLabel = l; if (l && !timer) timer = setInterval(() => { frame++; redraw(); }, 100); if (!l && timer) { clearInterval(timer); timer = null; } redraw(); },
    close: () => {
      if (closed) return; closed = true; if (timer) clearInterval(timer);
      try { si.setRawMode(false); } catch {}
      so.write('\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l');
      if (waiter) { const w = waiter; waiter = null; w(null); }
      si.pause();
    },
    setHeader() { redraw(); },
    _state: () => ({ input, cur }),
    hasHistory: true,
  };

  // Enter the alternate screen: the terminal's own scrollback is untouched and restored on exit.
  so.write('\x1b[?1049h\x1b[2J\x1b[?1000h\x1b[?1006h\x1b[?2004h');   // + mouse wheel reporting
  si.setRawMode(true); si.resume(); si.setEncoding('utf8');
  // Mouse events are split out of the byte stream here; everything else goes on to the key parser.
  const keys = new PassThrough();
  const feedKeys = text => {
    const rest = text.replace(/\x1b\[<(\d+);\d+;\d+[Mm]/g, (m, b) => {
      b = +b; if (b === 64) { scroll += 3; redraw(); } else if (b === 65) { scroll = Math.max(0, scroll - 3); redraw(); }
      return '';
    });
    if (rest) keys.write(rest);
  };
  si.on('data', d => {
    let text = String(d);
    for (;;) {
      if (inPaste) {
        const e = text.indexOf('\x1b[201~');
        if (e < 0) { pasteBuf += text; return; }
        pasteBuf += text.slice(0, e); text = text.slice(e + 6); inPaste = false;
        const ins = pasteBuf.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ''); pasteBuf = '';
        input = input.slice(0, cur) + ins + input.slice(cur); cur += ins.length; redraw();
        if (!text) return; continue;
      }
      const st = text.indexOf('\x1b[200~');
      if (st < 0) return feedKeys(text);
      if (st > 0) feedKeys(text.slice(0, st));
      text = text.slice(st + 6); inPaste = true;
      if (!text) return;
    }
  });
  readline.emitKeypressEvents(keys, { escapeCodeTimeout: 50 });   // quick Esc
  so.on('resize', () => { cache.key = ''; redraw(); });
  process.on('exit', () => { if (!closed) { try { si.setRawMode(false); } catch {} so.write('\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l'); } });

  const submit = () => {
    if (!waiter) { notice = 'Busy: wait for the answer, or press Esc to stop.'; redraw(); return; }
    const text = input, w = waiter; waiter = null;
    if (!secret && text.trim() && label.includes('>') && !label.includes('Approve') && hist[hist.length - 1] !== text) { hist.push(text); if (onHistory) try { onHistory(text); } catch {} }
    hi = -1; input = ''; cur = 0; scroll = 0;
    io.print(label + (secret ? '••••••••' : text.replace(/\n/g, '\n  '))); label = ''; secret = false; w(text);
  };
  const page = () => Math.max(1, (so.rows || 24) - 5);

  keys.on('keypress', (s, k = {}) => {
    if (closed) return;
    const n = k.name;
    if (menu) {
      const m = menu, N = m.items.length;
      if (n === 'up') m.sel = (m.sel + N - 1) % N; else if (n === 'down') m.sel = (m.sel + 1) % N;
      else if (n === 'home') m.sel = 0; else if (n === 'end') m.sel = N - 1;
      else if (n === 'return' || n === 'enter') { menu = null; m.res(m.sel); }
      else if (n === 'escape' || (k.ctrl && n === 'c')) { menu = null; m.res(-1); }
      else if (s && /^[1-9]$/.test(s) && +s <= N) { menu = null; m.res(+s - 1); }
      return redraw();
    }
    if (k.ctrl && n === 'c') return io.onInterrupt('ctrlc');
    if (k.ctrl && n === 'b') return io.toggleSidebar();
    if (k.ctrl && (n === 'o' || n === 'p' || n === 't')) return io.onHotkey(n === 'o' ? 'mode' : n === 'p' ? 'provider' : 'effort');
    if (n === 'escape') return io.onInterrupt('esc');
    if (n === 'return' || n === 'enter') return submit();
    if (n === 'backspace') { if (cur > 0) { input = input.slice(0, cur - 1) + input.slice(cur); cur--; } }
    else if (n === 'delete') input = input.slice(0, cur) + input.slice(cur + 1);
    else if (n === 'left') cur = Math.max(0, cur - 1);
    else if (n === 'right') cur = Math.min(input.length, cur + 1);
    else if (n === 'home' || (k.ctrl && n === 'a')) cur = 0;
    else if (n === 'end') { scroll = 0; cur = input.length; }
    else if (k.ctrl && n === 'e') cur = input.length;
    else if (k.ctrl && n === 'u') { input = input.slice(cur); cur = 0; }
    else if (k.ctrl && n === 'k') input = input.slice(0, cur);
    else if (k.ctrl && n === 'w') { const m = input.slice(0, cur).match(/\S*\s*$/); const d = m ? m[0].length : 0; input = input.slice(0, cur - d) + input.slice(cur); cur -= d; }
    else if (k.ctrl && n === 'l') { cache.key = ''; so.write('\x1b[2J'); }
    else if (n === 'pageup') scroll += page();
    else if (n === 'pagedown') scroll = Math.max(0, scroll - page());
    else if (n === 'up') { if (hist.length) { hi = hi < 0 ? hist.length - 1 : Math.max(0, hi - 1); input = hist[hi]; cur = input.length; } }
    else if (n === 'down') { if (hi >= 0) { hi++; input = hi >= hist.length ? '' : hist[hi]; if (hi >= hist.length) hi = -1; cur = input.length; } }
    else if (n === 'tab') {
      if (input.startsWith('/') && !input.includes(' ')) {
        const m = commands.filter(c => c.startsWith(input));
        if (m.length === 1) { input = m[0] + ' '; cur = input.length; }
        else if (m.length > 1) { let p = m[0]; for (const c of m) while (!c.startsWith(p)) p = p.slice(0, -1); input = p; cur = p.length; notice = m.join('  '); }
      }
    }
    else if (s && !k.ctrl && !k.meta && s >= ' ' && s !== '\x7f') { input = input.slice(0, cur) + s + input.slice(cur); cur += s.length; }
    else return;
    redraw();
  });
  redraw();
  return io;
}

function makeIo(opts) {
  const useTui = process.stdin.isTTY && process.stdout.isTTY && !opts.plain;
  return useTui ? tuiIo(opts) : lineIo(opts);
}

module.exports = { makeIo, wrapLine, vlen };
