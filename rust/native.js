#!/usr/bin/env node
// One entry point for the native build, used by the npm scripts:
//   npm run native:dist    build the installer / release for this OS
//                          (build-installer.bat or build-installer.sh)
//   npm run native:start   build the native browser (debug) and run it
//   npm run native:test    unit tests and the smoke run (Windows)
'use strict';

const { spawn, spawnSync } = require('child_process');
const path = require('path');

const root = path.resolve(__dirname, '..');
const win = process.platform === 'win32';

function run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: root, shell: false, ...opts });
    if (r.error) {
        console.error(`could not start ${cmd}: ${r.error.message}`);
        process.exit(1);
    }
    if (r.status !== 0)
        process.exit(r.status ?? 1);
}

function powershell(file, ...args) {
    run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, file), ...args]);
}

const what = process.argv[2];
switch (what) {
    case 'dist':
        if (win)
            run('cmd', ['/c', path.join(root, 'build-installer.bat')], { env: { ...process.env, NORTHSTAR_NO_PAUSE: '1' } });
        else
            run('bash', [path.join(root, 'build-installer.sh')]);
        break;
    case 'start':
        if (!win) {
            console.error('native:start runs on Windows for now; on macOS or Linux build with native:dist.');
            process.exit(1);
        }
        // Builds against CEF and copies its runtime next to the binary.
        powershell('cef-dev.ps1');
        // Left running on its own; this script ends.
        spawn(path.join(__dirname, 'target', 'debug', 'northstar.exe'), [], { cwd: root, stdio: 'ignore', detached: true }).unref();
        break;
    case 'test':
        if (!win) {
            console.error('native:test runs on Windows for now.');
            process.exit(1);
        }
        powershell('cef-dev.ps1', '-Test', '-Smoke');
        break;
    default:
        console.error('usage: node rust/native.js dist|start|test');
        process.exit(1);
}
