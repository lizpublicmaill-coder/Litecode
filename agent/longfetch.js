'use strict';
// fetch() for model calls with no built-in time limit. Node's own fetch gives up after about 5 minutes without any
// bytes, which kills long "thinking" on slow models. This one waits until the model answers, the caller aborts,
// or the server closes the connection. Returns a normal Response.
const http = require('http');
const https = require('https');
const { Readable } = require('stream');

function longFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { return reject(new TypeError('Invalid URL: ' + url)); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new TypeError('Unsupported protocol ' + u.protocol));
    if (signal && signal.aborted) return reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
    const lib = u.protocol === 'https:' ? https : http;
    const buf = body == null ? null : Buffer.from(body);
    const req = lib.request(u, { method, headers: { ...headers, ...(buf ? { 'Content-Length': buf.length } : {}) }, agent: false }, res => {
      const h = new Headers(); for (const [k, v] of Object.entries(res.headers)) { try { h.set(k, Array.isArray(v) ? v.join(', ') : String(v)); } catch {} }
      const nobody = method === 'HEAD' || [101, 204, 205, 304].includes(res.statusCode);
      if (nobody) res.resume();
      resolve(new Response(nobody ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage || '', headers: h }));
    });
    req.setTimeout(0); req.on('socket', s => { s.setTimeout(0); s.setKeepAlive(true, 30000); });   // keep-alive probes stop NATs from dropping a long silent request
    req.on('error', reject);
    const onAbort = () => { req.destroy(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })); };
    if (signal) { signal.addEventListener('abort', onAbort, { once: true }); req.on('close', () => signal.removeEventListener('abort', onAbort)); }
    req.end(buf);
  });
}
module.exports = { longFetch };
