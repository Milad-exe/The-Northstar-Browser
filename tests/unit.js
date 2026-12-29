// npm run test:unit, runs in plain Node
// electron is stubbed through require.cache
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Module = require('module');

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

let passed = 0;
const failures = [];
// async tests finish later, the report waits for them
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

{
    const dir = path.join(__dirname, 'unit');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort() : [];
    for (const f of files) {
        try { require(path.join(dir, f))({ test, assert, root, path, fs, electronStub, tabsWith }); }
        catch (err) { failures.push({ name: `load ${f}`, err }); }
    }
}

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
