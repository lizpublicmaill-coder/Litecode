const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const fs = require('fs'), path = require('path');
// Fixed data folder (%APPDATA%\LiteCode) regardless of how the app is packaged.
app.setPath('userData', path.join(app.getPath('appData'), 'LiteCode'));
const aborts = new Map();
const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
const defDir = () => app.getPath('userData');
const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) || {}; } catch { return {}; } };
const patchCfg = o => { fs.mkdirSync(defDir(), { recursive: true }); fs.writeFileSync(cfgFile(), JSON.stringify({ ...readCfg(), ...o })); };
const dir = () => { const d = readCfg().dir; if (d && fs.existsSync(d)) return d; return defDir(); };
const setDir = d => patchCfg({ dir: d });
require('./agent/ipc')({ ipcMain, dialog, app, readCfg, patchCfg });
const { applyEffort } = require('./agent/effort');
const file = () => path.join(dir(), 'data.json');
ipcMain.handle('dir:get', () => ({ dir: dir() }));
ipcMain.handle('dir:pick', async () => {
  const r = await dialog.showOpenDialog({ title: 'Choose chat folder', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return {};
  const d = r.filePaths[0], target = path.join(d, 'data.json');
  if (!fs.existsSync(target)) { try { fs.copyFileSync(file(), target); } catch {} }
  setDir(d); return { dir: d };
});
ipcMain.handle('dir:reset', () => { setDir(defDir()); return { dir: defDir() }; });

ipcMain.handle('store:get', () => { try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { return null; } });
ipcMain.handle('store:set', (_, d) => { const f = file(), t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(d)); fs.renameSync(t, f); });
ipcMain.handle('open', (_, u) => /^https?:\/\//.test(u) && shell.openExternal(u));
ipcMain.handle('models:list', async (_, p) => {
  try {
    const base = p.baseUrl.replace(/\/+$/, ''), an = p.type === 'anthropic';
    if (p.type === 'gemini') {
      const r = await fetch(base + '/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': p.apiKey } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      return { ids: (j.models || []).filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
        .map(m => m.name.replace(/^models\//, '')).sort() };
    }
    const h = an ? { 'x-api-key': p.apiKey, 'anthropic-version': '2023-06-01' } : (p.apiKey ? { Authorization: 'Bearer ' + p.apiKey } : {});
    const r = await fetch(base + (an ? '/v1/models?limit=100' : '/models'), { headers: h });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return { ids: (j.data || j.models || []).map(x => x.id || x.name).filter(Boolean).sort() };
  } catch (e) { return { error: e.message }; }
});
const conv = (m, an) => {
  if (!m.images?.length) return { role: m.role, content: m.content };
  const imgs = m.images.map(d => an
    ? { type: 'image', source: { type: 'base64', media_type: d.match(/:(.*?);/)[1], data: d.split(',')[1] } }
    : { type: 'image_url', image_url: { url: d } });
  const txt = m.content ? [{ type: 'text', text: m.content }] : [];
  return { role: m.role, content: [...imgs, ...txt] };
};
ipcMain.on('chat:stop', (_, id) => aborts.get(id)?.abort());

ipcMain.handle('chat:start', async (e, { id, p, messages: raw, system, effort }) => {
  const messages = raw.map(x => conv(x, p.type === 'anthropic'));
  const send = (t, v) => !e.sender.isDestroyed() && e.sender.send('chat:evt', { id, t, v });
  const ac = new AbortController(); aborts.set(id, ac);
  const base = p.baseUrl.replace(/\/+$/, '');
  let url, headers = { 'Content-Type': 'application/json' }, body;
  if (p.type === 'gemini') {
    url = `${base}/v1beta/models/${encodeURIComponent(p.model)}:streamGenerateContent?alt=sse`;
    headers['x-goog-api-key'] = p.apiKey;
    body = {
      contents: raw.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [
          ...(m.images || []).map(d => ({ inlineData: { mimeType: d.match(/:(.*?);/)[1], data: d.split(',')[1] } })),
          ...(m.content ? [{ text: m.content }] : [])
        ]
      })),
      ...(system && { systemInstruction: { parts: [{ text: system }] } })
    };
  } else if (p.type === 'anthropic') {
    url = base + '/v1/messages';
    headers['x-api-key'] = p.apiKey; headers['anthropic-version'] = '2023-06-01';
    body = { model: p.model, max_tokens: p.maxTokens || 4096, stream: true, messages, ...(system && { system }) };
  } else {
    url = base + '/chat/completions';
    if (p.apiKey) headers.Authorization = 'Bearer ' + p.apiKey;
    body = { model: p.model, stream: true, messages: system ? [{ role: 'system', content: system }, ...messages] : messages };
  }
  applyEffort(body, p, effort);
  try {
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 500)}`);
    const dec = new TextDecoder(); let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n'); buf = lines.pop();
      for (let l of lines) {
        l = l.trim(); if (!l.startsWith('data:')) continue;
        const d = l.slice(5).trim(); if (d === '[DONE]') continue;
        try {
          const j = JSON.parse(d);
          const th = p.type === 'gemini' ? (j.candidates?.[0]?.content?.parts || []).filter(x => x.thought && x.text).map(x => x.text).join('')
            : p.type === 'anthropic' ? (j.type === 'content_block_delta' && j.delta?.type === 'thinking_delta' ? j.delta.thinking : '')
            : (j.choices?.[0]?.delta?.reasoning_content || j.choices?.[0]?.delta?.reasoning || '');
          if (th) send('think', th);
          const txt = p.type === 'gemini' ? (j.candidates?.[0]?.content?.parts || []).filter(x => !x.thought).map(x => x.text || '').join('') : p.type === 'anthropic' ? (j.type === 'content_block_delta' ? j.delta?.text : '') : j.choices?.[0]?.delta?.content;
          if (txt) send('delta', txt);
        } catch {}
      }
    }
    send('done');
  } catch (err) { send(err.name === 'AbortError' ? 'done' : 'error', err.message); }
  finally { aborts.delete(id); }
});

// One-time copy of chats/settings from the old "LiteChat" data folder (the old folder is left untouched).
function migrateOldData() {
  try {
    const cur = app.getPath('userData');
    if (fs.existsSync(path.join(cur, 'data.json')) || fs.existsSync(path.join(cur, 'config.json'))) return;
    for (const n of ['LiteChat', 'litechat']) {
      const old = path.join(app.getPath('appData'), n);
      let copied = false;
      for (const f of ['data.json', 'config.json']) {
        const s = path.join(old, f);
        if (fs.existsSync(s)) { fs.mkdirSync(cur, { recursive: true }); fs.copyFileSync(s, path.join(cur, f)); copied = true; }
      }
      if (copied) return;
    }
  } catch {}
}

app.whenReady().then(async () => {
  migrateOldData();
  // First-run: ask where the app data folder should live.
  try {
    const cfg = readCfg();
    if (!cfg || !cfg.dir) {
      const r = await dialog.showOpenDialog({ title: 'Choose where LiteCode should store its data', properties: ['openDirectory', 'createDirectory'] });
      if (!r.canceled && r.filePaths[0]) { setDir(r.filePaths[0]); }
      else { setDir(defDir()); }
    }
  } catch {}
  const w = new BrowserWindow({ width: 1100, height: 750, backgroundColor: '#15151f', autoHideMenuBar: true, title: 'LiteCode',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true } });
  w.loadFile('index.html');
});
app.on('window-all-closed', () => app.quit());
