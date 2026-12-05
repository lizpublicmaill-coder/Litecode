'use strict';
// Trim files the app never uses from the packaged Electron folder (saves a few MB, nothing LiteCode needs).
const fs = require('fs');
const path = require('path');
exports.default = async function afterPack(ctx) {
  const dir = ctx.appOutDir; let saved = 0;
  for (const f of ['LICENSES.chromium.html', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll']) {
    const p = path.join(dir, f); try { saved += fs.statSync(p).size; fs.rmSync(p); } catch {}
  }
  console.log(`  • trimmed ${(saved / 1048576).toFixed(1)} MB of unused files`);
};
