'use strict';
// Windows only: put build/icon.ico on dist/litecode.exe. Usage: node scripts/set-icon.js
const path = require('path');
const exe = path.join(__dirname, '..', 'dist', 'litecode.exe');
const icon = path.join(__dirname, '..', 'build', 'icon.ico');
require('rcedit')(exe, { icon, 'version-string': { ProductName: 'LiteCode', FileDescription: 'LiteCode terminal agent', OriginalFilename: 'litecode.exe' } })
  .then(() => console.log('Icon set'))
  .catch(e => { console.error('Could not set icon:', e.message); process.exit(1); });
