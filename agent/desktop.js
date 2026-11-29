'use strict';
// Computer control (Windows only): see the screen, open/manage windows, mouse, keyboard, clipboard.
// Everything runs in the Electron main process through PowerShell; the model only *requests* actions.
// Modes: 'ask' (every input action asks; one prompt per task to allow screen viewing) | 'auto' (no prompts).
const { spawn } = require('child_process');

const S = d => ({ type: 'string', description: d });
const I = d => ({ type: 'integer', description: d });
const DESKTOP_TOOLS = ['windows', 'screenshot', 'mouse', 'type_text', 'press_keys', 'launch', 'focus_window', 'close_window', 'clipboard'];

const SCHEMAS = {
  windows: { description: 'List open top-level windows (id, process, title). Use the id with focus_window / close_window / screenshot.', parameters: { type: 'object', properties: {} } },
  screenshot: {
    description: 'Capture the screen (or one window) and show it to you as an image. Coordinates for the mouse tool are pixels of the most recent screenshot image. Take a new screenshot after every action that changes the screen.',
    parameters: { type: 'object', properties: { windowId: I('Optional window id from "windows" to capture only that window.') } },
  },
  mouse: {
    description: 'Move/click/scroll/drag the mouse. x and y are pixels in the LAST screenshot image.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'scroll', 'drag'], description: 'What to do.' },
      x: I('X in screenshot pixels.'), y: I('Y in screenshot pixels.'),
      x2: I('drag only: end X.'), y2: I('drag only: end Y.'),
      amount: I('scroll only: notches, positive = up, negative = down.'),
    }, required: ['action', 'x', 'y'] },
  },
  type_text: { description: 'Type text into the focused control, as if on the keyboard. Newlines press Enter.', parameters: { type: 'object', properties: { text: S('Text to type (max 2000 chars).') }, required: ['text'] } },
  press_keys: {
    description: 'Press a key or shortcut using Windows SendKeys syntax, e.g. "^c" (Ctrl+C), "%{F4}" (Alt+F4), "{ENTER}", "{TAB}", "^{ESC}". ^=Ctrl +=Shift %=Alt. The Windows key is not supported.',
    parameters: { type: 'object', properties: { keys: S('SendKeys string (max 200 chars).') }, required: ['keys'] },
  },
  launch: { description: 'Open an application, file, folder or URL with its default handler (like Win+R / double-click).', parameters: { type: 'object', properties: { target: S('Program name/path, file, folder or URL.'), args: S('Optional command-line arguments.') }, required: ['target'] } },
  focus_window: { description: 'Bring a window to the front.', parameters: { type: 'object', properties: { windowId: I('Window id from "windows".') }, required: ['windowId'] } },
  close_window: { description: 'Ask a window to close (like clicking X). Unsaved-changes prompts are not bypassed.', parameters: { type: 'object', properties: { windowId: I('Window id from "windows".') }, required: ['windowId'] } },
  clipboard: { description: 'Read or write the text clipboard.', parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['get', 'set'], description: 'get or set.' }, text: S('set only: the text.') }, required: ['action'] } },
};

/* ---------------------------- PowerShell helpers ---------------------------- */
// Embed any string as a PowerShell literal without quoting problems / injection.
const lit = s => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(String(s), 'utf8').toString('base64')}'))`;

const PREAMBLE = `
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @"
using System;using System.Runtime.InteropServices;
public class LCW{
 [DllImport("user32.dll")]public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")]public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")]public static extern void mouse_event(uint f,uint dx,uint dy,int d,UIntPtr e);
 [DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);
 [DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out RECT r);
 [StructLayout(LayoutKind.Sequential)]public struct RECT{public int L,T,R,B;}
}
"@
[void][LCW]::SetProcessDPIAware()
`;

const SCRIPTS = {
  windows: () => `$l=@(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object { [pscustomobject]@{ id=[int64]$_.MainWindowHandle; process=$_.ProcessName; title=$_.MainWindowTitle } });ConvertTo-Json -Compress -InputObject $l`,
  screenshot: ({ windowId, maxDim }) => `
$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;$L=$b.Left;$T=$b.Top;$W=$b.Width;$H=$b.Height
${windowId ? `$r=New-Object LCW+RECT;if(-not [LCW]::GetWindowRect([IntPtr][int64]${Number(windowId)},[ref]$r)){throw 'Window not found'};$L=$r.L;$T=$r.T;$W=$r.R-$r.L;$H=$r.B-$r.T;if($W -lt 1 -or $H -lt 1){throw 'Window has no size (minimized?)'}` : ''}
$bmp=New-Object Drawing.Bitmap $W,$H;$g=[Drawing.Graphics]::FromImage($bmp);$g.CopyFromScreen($L,$T,0,0,$bmp.Size);$g.Dispose()
$sc=[Math]::Min(1.0,${Number(maxDim)}/[Math]::Max($W,$H));$nw=[int][Math]::Max(1,[Math]::Round($W*$sc));$nh=[int][Math]::Max(1,[Math]::Round($H*$sc))
$o=New-Object Drawing.Bitmap $nw,$nh;$g2=[Drawing.Graphics]::FromImage($o);$g2.InterpolationMode='HighQualityBicubic';$g2.DrawImage($bmp,0,0,$nw,$nh);$g2.Dispose()
$ms=New-Object IO.MemoryStream;$o.Save($ms,[Drawing.Imaging.ImageFormat]::Png)
[pscustomobject]@{left=$L;top=$T;width=$nw;height=$nh;scale=$sc;png=[Convert]::ToBase64String($ms.ToArray())} | ConvertTo-Json -Compress`,
  mouse: ({ action, x, y, x2, y2, amount }) => {
    const move = (a, b) => `[void][LCW]::SetCursorPos(${a},${b});Start-Sleep -Milliseconds 40`;
    const click = (down, up) => `[LCW]::mouse_event(${down},0,0,0,[UIntPtr]::Zero);Start-Sleep -Milliseconds 40;[LCW]::mouse_event(${up},0,0,0,[UIntPtr]::Zero)`;
    switch (action) {
      case 'move': return move(x, y);
      case 'click': return `${move(x, y)};${click(2, 4)}`;
      case 'right_click': return `${move(x, y)};${click(8, 16)}`;
      case 'double_click': return `${move(x, y)};${click(2, 4)};Start-Sleep -Milliseconds 80;${click(2, 4)}`;
      case 'scroll': return `${move(x, y)};[LCW]::mouse_event(0x800,0,0,${Math.round(amount) * 120},[UIntPtr]::Zero)`;
      case 'drag': {
        const steps = 12; let s = `${move(x, y)};[LCW]::mouse_event(2,0,0,0,[UIntPtr]::Zero);`;
        for (let i = 1; i <= steps; i++) s += `[void][LCW]::SetCursorPos(${Math.round(x + (x2 - x) * i / steps)},${Math.round(y + (y2 - y) * i / steps)});Start-Sleep -Milliseconds 15;`;
        return s + `[LCW]::mouse_event(4,0,0,0,[UIntPtr]::Zero)`;
      }
      default: throw new Error('unknown mouse action');
    }
  },
  type_text: ({ text }) => [
    `$t=${lit(text)}`,
    `$t=$t.Replace("$([char]13)$([char]10)",[string][char]1).Replace([string][char]10,[string][char]1).Replace([string][char]13,[string][char]1)`,
    `$t=[regex]::Replace($t,'[+^%~(){}\\[\\]]',{param($m) '{'+$m.Value+'}'})`,
    `$t=$t.Replace([string][char]1,'{ENTER}')`,
    `[System.Windows.Forms.SendKeys]::SendWait($t)`,
  ].join(';'),
  press_keys: ({ keys }) => `[System.Windows.Forms.SendKeys]::SendWait(${lit(keys)})`,
  launch: ({ target, args }) => `$t=${lit(target)};${args ? `$a=${lit(args)};Start-Process -FilePath $t -ArgumentList $a` : 'Start-Process -FilePath $t'}`,
  focus_window: ({ windowId }) => `$h=[IntPtr][int64]${Number(windowId)};[void][LCW]::ShowWindow($h,9);if(-not [LCW]::SetForegroundWindow($h)){throw 'Could not focus window'}`,
  close_window: ({ windowId }) => `$p=Get-Process | Where-Object { $_.MainWindowHandle -eq ${Number(windowId)} } | Select-Object -First 1;if(-not $p){throw 'Window not found'};[void]$p.CloseMainWindow()`,
  clipboard: ({ action, text }) => action === 'get' ? `$c=Get-Clipboard -Raw;if($null -eq $c){$c=''};$c` : `Set-Clipboard -Value ${lit(text || '')}`,
};

function psArgs(script) {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PREAMBLE + '\n' + script, 'utf16le').toString('base64')];
}

/** Default runner: executes a script in PowerShell, resolves {code, stdout, stderr}. */
function runPowerShell(script, { timeoutMs = 20000, maxBytes = 25 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    let child, out = '', err = '', done = false;
    const end = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    try { child = spawn('powershell.exe', psArgs(script), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { return resolve({ code: -1, stdout: '', stderr: 'Could not start PowerShell' }); }
    const timer = setTimeout(() => { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch {} end({ code: -1, stdout: out, stderr: 'Timed out' }); }, timeoutMs);
    child.stdout.on('data', d => { if (out.length < maxBytes) out += d.toString(); });
    child.stderr.on('data', d => { if (err.length < 20000) err += d.toString(); });
    child.on('error', () => end({ code: -1, stdout: '', stderr: 'PowerShell failed to start' }));
    child.on('close', code => end({ code, stdout: out, stderr: err }));
  });
}

/* ------------------------------ implementation ------------------------------ */
const MAX_ACTIONS = 300;
const MAX_DIM = 1280;

/**
 * deps: { mode:'ask'|'auto', ask(req)->bool, run(script,opts)->{code,stdout,stderr}, platform, ToolError }
 * returns { IMPL, enabled }
 */
function createDesktopImpl({ mode, ask, run = runPowerShell, platform = process.platform, ToolError = Error }) {
  const state = { shot: { left: 0, top: 0, scale: 1 }, viewGranted: mode === 'auto', actions: 0 };
  const fail = m => { throw new ToolError(m); };
  const clean = s => String(s || '').replace(/\r/g, '').trim();

  async function exec(script, opts) {
    if (platform !== 'win32') fail('Computer control is only available on Windows.');
    if (++state.actions > MAX_ACTIONS) fail(`Computer-control action limit (${MAX_ACTIONS}) reached for this task.`);
    const r = await run(script, opts);
    if (r.code !== 0) fail('Windows command failed: ' + (clean(r.stderr).split('\n')[0] || 'unknown error').slice(0, 300));
    return r.stdout;
  }
  async function observe() {
    if (state.viewGranted) return;
    const ok = await ask({ tool: 'desktop', summary: 'Allow the agent to see your screen, open windows and clipboard for this task?', detail: 'Screenshots are sent to your AI provider. Close anything private first.' });
    if (!ok) fail('The user did not allow screen access.');
    state.viewGranted = true;
  }
  async function input(summary, detail) {
    if (mode === 'auto') return;
    if (!(await ask({ tool: 'desktop', summary, detail: detail || '' }))) fail('The user denied this action.');
  }
  const toScreen = (x, y) => ({ x: state.shot.left + Math.round(x / state.shot.scale), y: state.shot.top + Math.round(y / state.shot.scale) });
  const num = (v, n) => { if (!Number.isFinite(v)) fail(`"${n}" must be a number`); return v; };

  const IMPL = {
    async windows() {
      await observe();
      const out = clean(await exec(SCRIPTS.windows()));
      let list = []; try { const j = JSON.parse(out || '[]'); list = Array.isArray(j) ? j : [j]; } catch { fail('Could not read the window list'); }
      return { ok: true, windows: list.slice(0, 80) };
    },
    async screenshot({ windowId }) {
      await observe();
      const j = JSON.parse(clean(await exec(SCRIPTS.screenshot({ windowId, maxDim: MAX_DIM }), { timeoutMs: 30000 })) || '{}');
      if (!j.png) fail('Screenshot failed');
      state.shot = { left: j.left, top: j.top, scale: j.scale || 1 };
      return { ok: true, width: j.width, height: j.height, note: 'Image attached. Mouse coordinates are pixels in this image.', image: { mime: 'image/png', data: j.png } };
    },
    async mouse({ action, x, y, x2, y2, amount }) {
      num(x, 'x'); num(y, 'y');
      const p = toScreen(x, y);
      const q = action === 'drag' ? toScreen(num(x2, 'x2'), num(y2, 'y2')) : {};
      if (action === 'scroll') num(amount, 'amount');
      await input(`Mouse ${action} at (${x}, ${y})` + (action === 'drag' ? ` → (${x2}, ${y2})` : ''), `Screen position ${p.x}, ${p.y}`);
      await exec(SCRIPTS.mouse({ action, x: p.x, y: p.y, x2: q.x, y2: q.y, amount }));
      return { ok: true };
    },
    async type_text({ text }) {
      if (!text) fail('text is empty');
      if (text.length > 2000) fail('text is too long (max 2000 characters)');
      await input('Type text', text);
      await exec(SCRIPTS.type_text({ text }));
      return { ok: true, typed: text.length };
    },
    async press_keys({ keys }) {
      if (!keys || keys.length > 200 || /\0/.test(keys)) fail('keys must be 1-200 characters');
      await input('Press keys', keys);
      await exec(SCRIPTS.press_keys({ keys }));
      return { ok: true };
    },
    async launch({ target, args }) {
      if (!target || !target.trim()) fail('target is empty');
      await input('Open ' + target.trim().slice(0, 120), args ? 'Arguments: ' + args : '');
      await exec(SCRIPTS.launch({ target: target.trim(), args }));
      return { ok: true };
    },
    async focus_window({ windowId }) {
      await input(`Bring window ${windowId} to front`);
      await exec(SCRIPTS.focus_window({ windowId: num(windowId, 'windowId') }));
      return { ok: true };
    },
    async close_window({ windowId }) {
      await input(`Close window ${windowId}`, 'Sends a normal close request; apps may ask to save.');
      await exec(SCRIPTS.close_window({ windowId: num(windowId, 'windowId') }));
      return { ok: true };
    },
    async clipboard({ action, text }) {
      if (action === 'get') { await observe(); return { ok: true, text: clean(await exec(SCRIPTS.clipboard({ action }))).slice(0, 20000) }; }
      if (action !== 'set') fail('action must be get or set');
      if (typeof text !== 'string') fail('text is required for set');
      await input('Write to clipboard', text.slice(0, 500));
      await exec(SCRIPTS.clipboard({ action, text }));
      return { ok: true };
    },
  };
  return { IMPL, state };
}

module.exports = { DESKTOP_TOOLS, SCHEMAS, SCRIPTS, createDesktopImpl, runPowerShell, psArgs, lit, MAX_ACTIONS };
