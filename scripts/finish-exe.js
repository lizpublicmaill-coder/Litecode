'use strict';
// After pkg: dist/litecode-cli.exe is the terminal build. Make dist/litecode.exe the windowed app by flipping the
// PE "subsystem" from console (3) to GUI (2), so double-clicking it opens only the app window (no black console).
const fs = require('fs');
const path = require('path');

function setSubsystem(buf, value) {
  if (buf.readUInt16LE(0) !== 0x5a4d) throw new Error('Not a Windows executable');
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('PE header not found');
  const off = pe + 24 + 68;                 // optional header + Subsystem (same offset in PE32 and PE32+)
  const old = buf.readUInt16LE(off); buf.writeUInt16LE(value, off); return old;
}

if (require.main === module) {
  const dist = path.join(__dirname, '..', 'dist'), cli = path.join(dist, 'litecode-cli.exe'), gui = path.join(dist, 'litecode.exe');
  const buf = fs.readFileSync(cli);
  const old = setSubsystem(buf, 2);
  fs.writeFileSync(gui, buf);
  console.log(`litecode.exe written (subsystem ${old} -> 2); litecode-cli.exe is the terminal build`);
}
module.exports = { setSubsystem };
