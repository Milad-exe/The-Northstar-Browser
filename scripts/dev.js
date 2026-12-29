// npm run dev: starts Electron with --dev and restarts it when needed
// main.js reloads panels and swaps CSS on its own, only the main process and the chrome's
// scripts and html need a restart
// the chrome can't just reload, its tab strip is built from events and would come back empty
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const log = (msg) => console.log(`[dev] ${msg}`);

// the binary itself, not npx in a shell. on Windows kill() would only end the shell and the real
// process would keep holding the single-instance lock
const ELECTRON = require('electron');

// runs on your real profile, so close the installed app first

let electron = null;
let restarting = false;

let startedAt = 0;
let lockRetries = 0;
function start() {
    startedAt = Date.now();
    electron = spawn(ELECTRON, ['.', '--dev'], { cwd: ROOT, stdio: 'inherit' });
    electron.on('exit', (code) => {
        if (restarting) {
            restarting = false;
            // give the old one time to release the lock
            setTimeout(start, 700);
            return;
        }
        // it lost the lock to an instance that's still closing, so try again
        if (Date.now() - startedAt < 2500 && lockRetries < 5) {
            lockRetries++;
            log(`electron exited early (lock contention) — retrying (${lockRetries}/5)`);
            setTimeout(start, 900);
            return;
        }
        if (lockRetries >= 5)
            log('gave up: another Northstar is holding the profile lock. Close the installed app, then re-run `npm run dev`.');
        else
            log(`electron exited (${code})`);
        process.exit(code ?? 0);
    });
    electron.on('spawn', () => { setTimeout(() => { if (electron && electron.exitCode === null) lockRetries = 0; }, 3000); });
    log('electron started (real profile — close the installed app if a window does not appear)');
}

let timer = null;
function scheduleRestart(reason) {
    clearTimeout(timer);
    timer = setTimeout(() => {
        log(`restarting (${reason})`);
        restarting = true;
        // lets it save the session, then force it in case something hangs
        try { electron.kill('SIGTERM'); } catch {}
        const child = electron;
        setTimeout(() => { try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch {} }, 4000);
    }, 300);
}

// Windows also fires 'change' when a file is only read, so check the mtime and ignore the
// first moments after a start
const SETTLE_MS = 1800;
function maybeRestart(reason, fullPath) {
    if (Date.now() - startedAt < SETTLE_MS)
        return; // only reads during startup
    let mtime = 0;
    try { mtime = fs.statSync(fullPath).mtimeMs; }
    catch { return; } // file is gone
    if (mtime < startedAt)
        return; // not modified since we started
    scheduleRestart(reason);
}

// main process, can't hot-reload
for (const dir of ['features', 'ipc', 'preload']) {
    try { fs.watch(path.join(ROOT, dir), { recursive: true }, (_e, rel) => rel && maybeRestart(`${dir}/${rel}`, path.join(ROOT, dir, rel))); } catch {}
}
try { fs.watch(ROOT, (_e, rel) => { if (rel === 'main.js' || rel === 'app-paths.js') maybeRestart(rel, path.join(ROOT, rel)); }); } catch {}

// what the chrome window loads, see the script tags in renderer/Browser/index.html
// CSS isn't in here since it's swapped live
const CHROME_SOURCES = /^(renderer\.js|lib\/.+\.js|Browser\/.+\.(js|html))$/;
try {
    fs.watch(path.join(ROOT, 'renderer'), { recursive: true }, (_e, rel) => {
        if (!rel)
            return;
        const p = rel.split(path.sep).join('/');
        if (p.endsWith('.css') || !CHROME_SOURCES.test(p))
            return;
        maybeRestart(`renderer/${p}`, path.join(ROOT, 'renderer', rel));
    });
}
catch {}

// let Electron save the session first
process.on('SIGINT', () => {
    try { electron?.kill('SIGTERM'); } catch {}
    setTimeout(() => process.exit(0), 1500);
});
start();
