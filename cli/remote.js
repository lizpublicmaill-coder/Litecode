'use strict';
// Remote development over SSH ("build on a server"): copy LiteCode to the server, start it there, and open it
// through a private SSH tunnel. The agent, its tools and the project files all live on the server.
// Uses the system `ssh` (Windows 10/11 include it). Key or ssh-agent login only: LiteCode never asks for or stores passwords.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { pack } = require('./tarlite');

const APP_ROOT = path.join(__dirname, '..');
const PAYLOAD = ['cli', 'agent', 'ui', 'package.json'];
const sshBin = () => process.env.LITECODE_SSH || 'ssh';
const fail = (message, code) => Object.assign(new Error(message), { code });

function validate(s) {
  const host = String(s.host || '').trim(), port = s.port === '' || s.port == null ? 22 : Number(s.port);
  if (!host || !/^[A-Za-z0-9_.@:\[\]-]+$/.test(host) || host.startsWith('-')) throw fail('Enter the server as user@host (letters, numbers, dots and dashes only).', 'bad');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('The SSH port must be between 1 and 65535.', 'bad');
  const identity = String(s.identity || '').trim();
  if (identity) { try { if (!fs.statSync(identity).isFile()) throw 0; } catch { throw fail('That key file does not exist on this computer.', 'bad'); } }
  const folder = String(s.folder || '~').trim() || '~';
  if (/[\0\r\n]/.test(folder)) throw fail('That folder name is not valid.', 'bad');
  return { host, port, identity, folder };
}
const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
const remotePath = p => (p === '~' ? '"$HOME"' : p.startsWith('~/') ? '"$HOME"/' + shq(p.slice(2)) : shq(p));

function baseArgs(v, { trust } = {}) {
  const a = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', '-p', String(v.port)];
  if (trust) a.push('-o', 'StrictHostKeyChecking=accept-new');
  if (v.identity) a.push('-i', v.identity, '-o', 'IdentitiesOnly=yes');
  return a;
}
function explain(stderr, code) {
  const t = String(stderr || '');
  if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(t)) return fail(/CHANGED/.test(t) ? 'The server\'s identity changed since you last connected. Remove its old line from your known_hosts file if you trust the change.' : 'This server is not in your known hosts yet.', /CHANGED/.test(t) ? 'hostchanged' : 'hostkey');
  if (/permission denied/i.test(t)) return fail('The server refused your key. Pick the right key file, or add your key to ssh-agent (password logins are not supported).', 'auth');
  if (/could not resolve|name or service not known|no address associated/i.test(t)) return fail('Could not find that server. Check the host name.', 'net');
  if (/connection (refused|timed out)|timed out|no route to host|network is unreachable/i.test(t)) return fail('Could not reach the server (connection refused or timed out). Check the host, port and your network.', 'net');
  if (/ENOENT/.test(t)) return fail('The ssh program was not found. On Windows turn on "OpenSSH Client" in Optional features.', 'nossh');
  return fail((t.trim().split('\n').slice(-2).join(' ') || 'SSH failed (exit ' + code + ').').slice(0, 300), 'ssh');
}

function run(v, cmd, { input, trust, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    let p; try { p = spawn(sshBin(), [...baseArgs(v, { trust }), '--', v.host, cmd], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return reject(explain(String(e.message || 'ENOENT'))); }
    let out = '', err = ''; const timer = setTimeout(() => { p.kill(); reject(fail('The server took too long to answer.', 'net')); }, timeout);
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('error', e => { clearTimeout(timer); reject(explain(e.code === 'ENOENT' ? 'ENOENT' : e.message)); });
    p.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(explain(err, code)); });
    p.stdin.on('error', () => {}); p.stdin.end(input || undefined);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const tryOne = n => { if (n > 20) return reject(fail('No free local port.', 'net')); const p = 20000 + crypto.randomInt(40000); const s = net.createServer(); s.once('error', () => tryOne(n + 1)); s.listen(p, '127.0.0.1', () => s.close(() => resolve(p))); };
    tryOne(0);
  });
}
const httpHead = (port, p) => new Promise((resolve, reject) => { const r = http.get({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}` }, timeout: 5000 }, res => { res.resume(); resolve(res.statusCode); }); r.on('error', reject); r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); }); });

function createRemote({ onEvent = () => {}, getProviders = () => null } = {}) {
  const sessions = new Map();   // id -> { child, url, label }
  const status = id => { const s = sessions.get(id); return s ? { state: s.url ? 'ok' : 'run', url: s.url || null } : { state: 'off' }; };

  async function connect(server, { trust = false } = {}) {
    const id = server.id; if (sessions.has(id)) throw fail('Already connecting or connected.', 'busy');
    const v = validate(server), say = (step, msg) => onEvent({ id, state: 'run', step, msg });
    const sess = { child: null, url: null, label: server.name || v.host }; sessions.set(id, sess);
    try {
      say('check', 'Connecting to ' + v.host + '…');
      const info = (await run(v, 'echo LC_OK; uname -s; (command -v node >/dev/null 2>&1 && node -v) || echo NONODE', { trust })).split('\n').map(x => x.trim());
      if (info[0] !== 'LC_OK') throw fail('The server did not answer as expected.', 'ssh');
      if (!/^(Linux|Darwin)$/.test(info[1] || '')) throw fail('Only Linux and macOS servers are supported (this one reports "' + (info[1] || 'unknown') + '").', 'os');
      const major = parseInt(String(info[2] || '').replace(/^v/, ''), 10);
      if (!(major >= 18)) throw fail('The server needs Node.js 18 or newer' + (info[2] && info[2] !== 'NONODE' ? ' (found ' + info[2] + ')' : ' (not installed)') + '. Install it there (for example with nvm), then connect again.', 'node');

      say('install', 'Preparing LiteCode on the server…');
      const { tgz } = pack(APP_ROOT, PAYLOAD); const hash = crypto.createHash('sha256').update(tgz).digest('hex').slice(0, 12);
      const dir = `$HOME/.litecode-remote/app-${hash}`;
      const have = (await run(v, `[ -f "${dir}/.ok" ] && echo HAVE || echo NEED`, { trust })).trim();
      if (have !== 'HAVE') {
        say('upload', 'Copying LiteCode to the server (' + Math.ceil(tgz.length / 1024) + ' KB)…');
        await run(v, `d="${dir}"; rm -rf "$d" && mkdir -p "$d" && tar -xzf - -C "$d" && touch "$d/.ok"`, { input: tgz, trust, timeout: 120000 });
      }

      say('start', 'Starting LiteCode on the server…');
      const port = await freePort(), token = crypto.randomBytes(24).toString('hex');
      const remoteCmd = `cd "${dir}" && mkdir -p "$HOME/.litecode-remote/data" && LITECODE_HOME="$HOME/.litecode-remote/data" exec node cli/litecode.js --remote --port ${port} --label ${shq(sess.label)} ${remotePath(v.folder)}`;
      const child = spawn(sshBin(), [...baseArgs(v, { trust }), '-o', 'ExitOnForwardFailure=yes', '-L', `${port}:127.0.0.1:${port}`, '--', v.host, remoteCmd], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      sess.child = child;
      const cfg = server.sendProviders ? getProviders() : null;
      child.stdin.on('error', () => {}); child.stdin.write(JSON.stringify({ token, ...(cfg ? { config: cfg } : {}) }) + '\n');
      await new Promise((resolve, reject) => {
        let out = '', err = '', done = false;
        const finish = (e) => { if (done) return; done = true; clearTimeout(t); e ? reject(e) : resolve(); };
        const t = setTimeout(() => finish(fail('The server did not start LiteCode in time.' + (err ? ' ' + err.trim().split('\n').slice(-1)[0] : ''), 'start')), 40000);
        child.stdout.on('data', d => { out += d; if (/LITECODE_READY/.test(out)) finish(); });
        child.stderr.on('data', d => err += d);
        child.on('error', e => finish(explain(e.code === 'ENOENT' ? 'ENOENT' : e.message)));
        child.on('close', code => finish(explain(err || out, code)));
      });
      for (let i = 0; i < 20; i++) { try { if ((await httpHead(port, '/?t=' + token)) === 302) break; } catch {} if (i === 19) throw fail('The tunnel to the server did not open.', 'tunnel'); await new Promise(r => setTimeout(r, 250)); }
      sess.url = `http://127.0.0.1:${port}/?t=${token}`;
      child.on('close', () => { if (sessions.get(id) === sess) { sessions.delete(id); onEvent({ id, state: 'off', msg: 'The connection to ' + sess.label + ' ended.' }); } });
      onEvent({ id, state: 'ok', url: sess.url, label: sess.label });
      return { url: sess.url, label: sess.label };
    } catch (e) {
      sessions.delete(id); try { sess.child && sess.child.kill(); } catch {}
      onEvent({ id, state: 'err', code: e.code || 'ssh', msg: e.message }); throw e;
    }
  }
  function disconnect(id) { const s = sessions.get(id); if (!s) return false; sessions.delete(id); try { s.child && s.child.kill(); } catch {} onEvent({ id, state: 'off' }); return true; }
  function closeAll() { for (const id of [...sessions.keys()]) disconnect(id); }
  return { connect, disconnect, closeAll, status, sessions };
}
module.exports = { createRemote, validate, shq, remotePath };
