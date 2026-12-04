'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { createRemote, validate, shq, remotePath } = require('../cli/remote');
const { pack } = require('../cli/tarlite');

// A stand-in for `ssh` that runs the "remote" command on this machine, so the whole connect flow can be tested.
function fakeSsh(dir, home) {
  const f = path.join(dir, 'fake-ssh.js');
  fs.writeFileSync(f, `#!/usr/bin/env node
const a = process.argv.slice(2); let i = 0; const opts = [];
while (i < a.length && a[i] !== '--') { if (['-o','-p','-i','-L'].includes(a[i])) { opts.push(a[i+1]); i += 2; } else i++; }
const host = a[i+1], cmd = a[i+2];
if (host === 'denied@srv') { process.stderr.write('user@srv: Permission denied (publickey).\\n'); process.exit(255); }
if (host === 'new@srv' && !opts.includes('StrictHostKeyChecking=accept-new')) { process.stderr.write('Host key verification failed.\\n'); process.exit(255); }
if (host === 'old@srv') { process.stdout.write('LC_OK\\nLinux\\nv16.0.0\\n'); process.exit(0); }
require('child_process').spawn('sh', ['-c', cmd], { stdio: 'inherit', env: { ...process.env, HOME: ${JSON.stringify(home)}, LITECODE_HOME: '' } }).on('exit', c => process.exit(c || 0));
`);
  fs.chmodSync(f, 0o755); return f;
}
const head = (port, p, cookie) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers: { host: `127.0.0.1:${port}`, ...(cookie ? { cookie } : {}) } }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: b })); }).on('error', rej));

test('server details are validated and quoted safely', () => {
  assert.throws(() => validate({ host: '-oProxyCommand=evil' }), /user@host/);
  assert.throws(() => validate({ host: 'a b' }), /user@host/);
  assert.throws(() => validate({ host: 'me@x', port: 99999 }), /port/);
  assert.throws(() => validate({ host: 'me@x', identity: '/nope/key' }), /key file/);
  assert.deepStrictEqual(validate({ host: 'me@box.example.com', port: '2222' }), { host: 'me@box.example.com', port: 2222, identity: '', folder: '~' });
  assert.strictEqual(shq("a'b"), "'a'\\''b'");
  assert.strictEqual(remotePath('~'), '"$HOME"'); assert.strictEqual(remotePath('~/my app'), `"$HOME"/'my app'`); assert.strictEqual(remotePath("/srv/it's"), "'/srv/it'\\''s'");
});

test('tar payload is readable by tar', () => {
  const { tgz, files } = pack(path.join(__dirname, '..'), ['cli', 'package.json']);
  assert.ok(files.includes('cli/serve.js') && files.includes('package.json'));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-tar-')); const r = spawnSync('tar', ['-xzf', '-', '-C', d], { input: tgz });
  assert.strictEqual(r.status, 0, String(r.stderr)); assert.ok(fs.existsSync(path.join(d, 'cli/serve.js')));
});

test('connect: installs on the "server", tunnels, serves, and disconnects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-rm-')), home = path.join(dir, 'srvhome'); fs.mkdirSync(path.join(home, 'work'), { recursive: true });
  fs.writeFileSync(path.join(home, 'work', 'hello.txt'), 'x');
  process.env.LITECODE_SSH = fakeSsh(dir, home);
  const events = []; const r = createRemote({ onEvent: e => events.push(e), getProviders: () => ({ providers: [{ name: 'P', type: 'openai', baseUrl: 'http://x/v1', apiKey: 'sk-test', model: 'm' }], active: 0 }) });
  const rec = { id: 's1', name: 'My box', host: 'me@srv', port: 22, folder: '~/work', sendProviders: true };
  const { url, label } = await r.connect(rec);
  assert.strictEqual(label, 'My box'); const u = new URL(url);
  assert.ok(events.some(e => e.step === 'upload') && events.at(-1).state === 'ok');
  assert.ok(fs.readdirSync(path.join(home, '.litecode-remote')).some(n => n.startsWith('app-')));
  const first = await head(u.port, u.pathname + u.search); assert.strictEqual(first.status, 302);
  const page = await head(u.port, '/', first.headers['set-cookie'][0].split(';')[0]); assert.strictEqual(page.status, 200);
  assert.strictEqual((await head(u.port, '/api/events')).status, 401, 'tunnel endpoint still needs the secret');
  const saved = JSON.parse(fs.readFileSync(path.join(home, '.litecode-remote', 'data', 'config.json'), 'utf8')); assert.strictEqual(saved.providers[0].apiKey, 'sk-test');
  assert.strictEqual(r.status('s1').state, 'ok');
  assert.ok(r.disconnect('s1'));
  await new Promise(res => setTimeout(res, 800));
  await assert.rejects(head(u.port, '/'), /ECONNREFUSED/);
  // second connect reuses the installed copy (no upload)
  events.length = 0; await r.connect({ ...rec, id: 's2' }); assert.ok(!events.some(e => e.step === 'upload')); r.closeAll();
});

test('connect failures say what to do', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-rm2-')); process.env.LITECODE_SSH = fakeSsh(dir, dir);
  const r = createRemote({});
  await assert.rejects(r.connect({ id: 'a', host: 'denied@srv' }), e => e.code === 'auth');
  await assert.rejects(r.connect({ id: 'b', host: 'new@srv' }), e => e.code === 'hostkey');
  await r.connect({ id: 'b', host: 'new@srv', name: 'n' }, { trust: true }).then(x => r.disconnect('b'));
  await assert.rejects(r.connect({ id: 'c', host: 'old@srv' }), e => e.code === 'node' && /18/.test(e.message));
  process.env.LITECODE_SSH = '/nonexistent/ssh';
  await assert.rejects(r.connect({ id: 'd', host: 'me@srv' }), e => e.code === 'nossh');
});
