'use strict';
// LiteCode desktop app: a real window (Electron) around the same agent. No browser, no address bar.
// The agent still talks to its own private, token-protected server on 127.0.0.1 inside this process.
const { app, BrowserWindow, Menu, shell, dialog, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'build', 'icon.png');
let win = null, handle = null, quitting = false;
const extra = new Set();   // windows for servers connected over SSH

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

const stateFile = () => path.join(app.getPath('userData'), 'window.json');
function loadState() { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return {}; } }
function saveState() {
  if (!win || win.isDestroyed()) return;
  try { const b = win.getNormalBounds(); fs.writeFileSync(stateFile(), JSON.stringify({ ...b, max: win.isMaximized() })); } catch {}
}

// "New window" starts a second, independent LiteCode (own chat, own running task), so two chats can work at once.
async function newWindow(dir) {
  const { startServer, pickRoot } = require('../cli/serve');
  const h = await startServer({ root: pickRoot(dir || (handle && handle.state.root)), autoQuit: false, onQuit: () => {}, onNewWindow: d => newWindow(d), onRemote: (url, label, id) => remoteWindow(url, label, id, h) });
  const w = new BrowserWindow({ width: 1200, height: 800, minWidth: 760, minHeight: 520, title: 'LiteCode', icon: nativeImage.createFromPath(ICON), backgroundColor: '#0f0f14', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
  const origin = `http://127.0.0.1:${h.port}`;
  w.webContents.on('will-navigate', (e, u) => { if (!u.startsWith(origin + '/')) { e.preventDefault(); if (/^https?:/i.test(u)) shell.openExternal(u); } });
  w.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  w.on('closed', () => { try { h.close(); } catch {} });
  w.loadURL(h.url);
}

async function boot() {
  const { startServer, pickRoot } = require('../cli/serve');
  const arg = process.argv.slice(app.isPackaged ? 1 : 2).find(a => !a.startsWith('-'));
  const root = pickRoot(arg && fs.existsSync(arg) ? path.resolve(arg) : null);
  const opts = { root, autoQuit: false, onQuit: () => app.quit(), onRemote: (url, label, id) => remoteWindow(url, label, id), onNewWindow: d => newWindow(d) };
  // A fixed port keeps the window's saved settings (theme, drafts) between launches; fall back to any free port.
  try { handle = await startServer({ ...opts, port: 47615 }); } catch { handle = await startServer(opts); }
  app.on('before-quit', () => { quitting = true; try { handle.close(); } catch {} });
  makeWindow();
}

function makeWindow() {
  const st = loadState();
  win = new BrowserWindow({
    width: st.width || 1280, height: st.height || 820, x: st.x, y: st.y, minWidth: 760, minHeight: 520,
    title: 'LiteCode', icon: nativeImage.createFromPath(ICON), backgroundColor: '#0f0f14', autoHideMenuBar: true, show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false }
  });
  if (st.max) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('close', saveState);
  win.on('closed', () => { win = null; });
  const origin = `http://127.0.0.1:${handle.port}`;
  // Only the app itself may load in this window; web links open in the normal browser.
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin + '/')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('did-fail-load', (_e, code, desc) => { if (code !== -3) dialog.showErrorBox('LiteCode could not load', desc); });
  win.loadURL(handle.url);
}

function remoteWindow(url, label, id, owner) {
  const origin = new URL(url).origin;
  const w = new BrowserWindow({ width: 1280, height: 820, minWidth: 760, minHeight: 520, title: 'LiteCode — ' + label, icon: nativeImage.createFromPath(ICON), backgroundColor: '#0f0f14', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
  extra.add(w);
  w.webContents.on('will-navigate', (e, u) => { if (!u.startsWith(origin + '/')) { e.preventDefault(); if (/^https?:/i.test(u)) shell.openExternal(u); } });
  w.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/i.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  w.on('closed', () => { extra.delete(w); try { (owner || handle).remote && (owner || handle).remote.disconnect(id); } catch {} });   // closing the window ends the SSH session
  w.loadURL(url);
}

function menu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'LiteCode', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { label: 'New window', accelerator: 'CmdOrCtrl+Shift+N', click: () => newWindow() }, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] }
  ]));
}

app.on('window-all-closed', () => app.quit());
app.on('web-contents-created', (_e, wc) => { wc.on('page-title-updated', () => {}); });
app.on('activate', () => { if (!win && handle) makeWindow(); });
app.whenReady().then(() => { menu(); return boot(); }).catch(e => { dialog.showErrorBox('LiteCode could not start', String(e && e.stack || e)); app.quit(); });
