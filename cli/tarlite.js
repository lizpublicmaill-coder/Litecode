'use strict';
// Minimal tar.gz writer (ustar) so LiteCode can ship itself to a server without needing `tar` on this computer.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function header(name, size, mode) {
  const b = Buffer.alloc(512);
  if (Buffer.byteLength(name) > 99) throw new Error('path too long for tar: ' + name);
  b.write(name, 0); b.write(mode.toString(8).padStart(7, '0') + '\0', 100); b.write('0000000\0', 108); b.write('0000000\0', 116);
  b.write(size.toString(8).padStart(11, '0') + '\0', 124); b.write('00000000000\0', 136); b.write('        ', 148); b.write('0', 156); b.write('ustar\0', 257); b.write('00', 263);
  let sum = 0; for (const x of b) sum += x; b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return b;
}
function walk(root, rels, out = []) {
  for (const rel of rels) {
    const abs = path.join(root, rel); let st; try { st = fs.statSync(abs); } catch { continue; }
    if (st.isDirectory()) walk(root, fs.readdirSync(abs).sort().map(n => path.posix.join(rel.split(path.sep).join('/'), n)), out);
    else if (st.isFile()) out.push(rel.split(path.sep).join('/'));
  }
  return out;
}
function pack(root, rels) {
  const files = walk(root, rels), parts = [];
  for (const f of files) {
    const data = fs.readFileSync(path.join(root, f)); parts.push(header(f, data.length, 0o644), data); const pad = (512 - (data.length % 512)) % 512; if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return { tgz: zlib.gzipSync(Buffer.concat(parts)), files };
}
module.exports = { pack };
