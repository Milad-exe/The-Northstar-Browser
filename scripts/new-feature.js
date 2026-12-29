#!/usr/bin/env node
'use strict';
// node scripts/new-feature.js <name> [--panel]
// creates features/<name>.js and ipc/<name>.js, --panel adds a renderer/<Name>/ page with its own preload
// prints what you still have to add by hand
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const [, , rawName, ...flags] = process.argv;
const PANEL = flags.includes('--panel');

if (!rawName || !/^[a-z][a-z0-9-]*$/.test(rawName)) {
    console.error('usage: node scripts/new-feature.js <kebab-name> [--panel]');
    console.error('  name must be lower-kebab-case, e.g. reading-list');
    process.exit(1);
}

const kebab = rawName;
const camel = kebab.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const Pascal = camel[0].toUpperCase() + camel.slice(1);

function write(rel, contents) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) {
        console.error(`  SKIP ${rel} (already exists)`);
        return false;
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, contents);
    console.log(`  wrote ${rel}`);
    return true;
}

write(`features/${kebab}.js`, `'use strict';
const log = require('./log');

// settings have to be in DEFAULTS in features/persistence.js, otherwise set() drops them

function doSomething(input) {
    // TODO
    log.debug('${kebab}', 'doSomething', input);
    return { ok: true, echo: input };
}

module.exports = { doSomething };
`);

write(`ipc/${kebab}.js`, `'use strict';
// ipc/index.js loads this on its own
const log = require('../features/log');
const ${camel} = require('../features/${kebab}');

function register(ipcMain, { windowManager }) {
    ipcMain.handle('${kebab}:do', (_e, input) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return null;
        try { return ${camel}.doSomething(input); }
        catch (e) { log.warn('${kebab}', 'do failed', e); return null; }
    });
}

module.exports = { register };
`);

const bridge = `
exposeInternal('${camel}', {
    do: (input) => ipcRenderer.invoke('${kebab}:do', input),
});`;

if (PANEL) {
    write(`renderer/${Pascal}/index.html`, `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>${Pascal}</title>
  <link rel="stylesheet" href="../styles/ui.css">
  <link rel="stylesheet" href="../styles/surface.css">
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <div class="surface-card" id="panel">
    <div class="surface-head"><span data-i18n="${camel}.title">${Pascal}</span></div>
    <div class="surface-body" id="body"></div>
  </div>
  <script src="panel.js"></script>
</body>
</html>
`);
    write(`renderer/${Pascal}/styles.css`, `@layer components {
  /* the shared panel parts are in surface.css */
  #panel { min-width: 260px; }
}
`);
    write(`renderer/${Pascal}/panel.js`, `"use strict";
(() => {
    const api = window.${camel};
    if (!api) return;
    // TODO
})();
`);
    write(`preload/${kebab}-preload.js`, `const { contextBridge, ipcRenderer } = require('electron');
// sandboxed, so electron is the only thing it can require
contextBridge.exposeInMainWorld('${camel}', {
    do: (input) => ipcRenderer.invoke('${kebab}:do', input),
});
`);
}

console.log('\nAlmost there — two manual steps (both one-liners):\n');
console.log('1. Add the bridge to preload/preload.js (near the other exposeInternal calls):');
console.log(bridge.split('\n').map(l => '     ' + l).join('\n'));
if (PANEL) {
    console.log(`\n2. If the panel is a WebContentsView overlay, add its view to`);
    console.log(`   features/overlay-registry.js so it raises and resolves:`);
    console.log(`     windowRecord.${camel}Panel,   // in the windowRecord.* list inside overlayViewsOf()`);
    console.log(`\n   Create the view with preload preload/${kebab}-preload.js and`);
    console.log(`   loadFile(resolveAppFile('renderer/${Pascal}/index.html')).`);
} else {
    console.log('\n2. Call it from the renderer: window.' + camel + '.do(...)');
}
console.log('\nThe ipc handlers are already live (ipc/index.js auto-loads them).');
console.log('Verify with:  npm run test:unit  &&  npm run smoke\n');
