/**
 * Pure-logic unit tests — `npm run test:unit`. No Electron, no window: these
 * cover the parts that fail silently in a browser (a mis-parsed bookmark file,
 * a back/forward tree that loses an entry, a URL that should never have been
 * handed to the OS) and so are the parts worth pinning down.
 *
 * Modules that pull in `electron` are stubbed through require.cache, which is
 * why this file can run under plain node.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Module = require('module');

// ── Stub `electron` before anything requires it ──────────────────────────────
const electronStub = {
    app: {
        getPath: () => require('os').tmpdir(),
        getAppPath: () => path.join(__dirname, '..'),
        getVersion: () => '1.0.0',
        setAsDefaultProtocolClient: () => true,
        isDefaultProtocolClient: () => false,
        on: () => { },
    },
    safeStorage: { isEncryptionAvailable: () => false },
    net: { request: () => { throw new Error('no network in unit tests'); } },
    shell: {},
    dialog: {},
};
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'electron')
        return 'electron-stub';
    return realResolve.call(this, request, ...rest);
};
require.cache['electron-stub'] = { id: 'electron-stub', filename: 'electron-stub', loaded: true, exports: electronStub };

const root = path.join(__dirname, '..');
const tabsWith = require('./unit/tabs-with');

// ── Tiny harness ─────────────────────────────────────────────────────────────
let passed = 0;
const failures = [];
// An async test settles later; the report waits for every one of them.
const pending = [];
function test(name, fn) {
    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            pending.push(result.then(() => { passed++; }, (err) => { failures.push({ name, err }); }));
            return;
        }
        passed++;
    }
    catch (err) {
        failures.push({ name, err });
    }
}

// ── Test files by subject ────────────────────────────────────────────────────
// tests/unit/*.test.js export a function that receives this harness (the same
// `test`, `assert`, `root` and stubs), so each area keeps its tests in its own
// file. Electron is already stubbed above when they load.
{
    const dir = path.join(__dirname, 'unit');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort() : [];
    for (const f of files) {
        try { require(path.join(dir, f))({ test, assert, root, path, fs, electronStub, tabsWith }); }
        catch (err) { failures.push({ name: `load ${f}`, err }); }
    }
}

// ── Report ───────────────────────────────────────────────────────────────────
Promise.all(pending).then(() => {
    if (failures.length) {
        console.error(`\n${failures.length} of ${passed + failures.length} unit tests failed:\n`);
        for (const { name, err } of failures)
            console.error(`  ✗ ${name}\n    ${err.message.split('\n')[0]}`);
        console.error('');
        process.exit(1);
    }
    console.log(`✓ ${passed} unit tests passed`);
});
