'use strict';
// Windows only: put build/icon.ico on dist/litecode.exe. Usage: node scripts/set-icon.js
const path = require('path');
const rcedit = require('rcedit');
const icon = path.join(__dirname, '..', 'build', 'icon.ico');
(async () => {
  for (const [file, desc] of [['litecode.exe', 'LiteCode'], ['litecode-cli.exe', 'LiteCode (terminal)']]) {
    await rcedit(path.join(__dirname, '..', 'dist', file), { icon, 'version-string': { ProductName: 'LiteCode', FileDescription: desc, OriginalFilename: file } });
    console.log('Icon set on', file);
  }
})().catch(e => { console.error('Could not set icon:', e.message); process.exit(1); });
