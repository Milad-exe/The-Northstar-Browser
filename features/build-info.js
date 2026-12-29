'use strict';
// which build is this? logged at startup and shown in Settings > About
// packaged builds read build-stamp.json (written by scripts/dist.js), dev asks
// git, "+" = uncommitted changes
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

let _cache = null;

function get() {
    if (_cache)
        return _cache;
    const info = {
        version: '',
        commit: 'unknown',
        builtAt: '',
        mode: app.isPackaged ? 'packaged' : 'dev',
    };
    try { info.version = app.getVersion(); }
    catch (e) { /* not ready */ }
    try {
        const stampPath = path.join(app.getAppPath(), 'build-stamp.json');
        if (fs.existsSync(stampPath)) {
            const s = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
            if (s.commit) info.commit = String(s.commit);
            if (s.builtAt) info.builtAt = String(s.builtAt);
        }
    }
    catch (e) { /* no stamp */ }
    // the packed build has no .git
    if (info.commit === 'unknown' && !app.isPackaged) {
        try {
            const { execSync } = require('child_process');
            const cwd = app.getAppPath();
            const rev = execSync('git rev-parse --short HEAD', { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
            let dirty = '';
            try { if (execSync('git status --porcelain', { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()) dirty = '+'; }
            catch (e) {  }
            info.commit = rev + dirty;
            if (!info.builtAt) info.builtAt = 'dev';
        }
        catch (e) { /* not a git checkout */ }
    }
    _cache = info;
    return info;
}

// e.g. "Northstar 1.0.0 (e3fa1cb+) dev [dev]"
function label() {
    const i = get();
    return `Northstar ${i.version} (${i.commit})${i.builtAt ? ' ' + i.builtAt : ''} [${i.mode}]`;
}

// same, but runs git async. the sync one costs ~100 ms at startup
// fills the cache, so get() and label() are instant after this
function labelAsync() {
    if (_cache || app.isPackaged)
        return Promise.resolve(label());
    const { execFile } = require('child_process');
    const cwd = app.getAppPath();
    const git = (args) => new Promise((resolve) => {
        execFile('git', args, { cwd, windowsHide: true }, (err, out) => resolve(err ? null : String(out).trim()));
    });
    return Promise.all([git(['rev-parse', '--short', 'HEAD']), git(['status', '--porcelain'])]).then(([rev, status]) => {
        if (!_cache) {
            let version = '';
            try { version = app.getVersion(); }
            catch (e) { /* not ready */ }
            _cache = {
                version,
                commit: rev ? rev + (status ? '+' : '') : 'unknown',
                builtAt: rev ? 'dev' : '',
                mode: 'dev',
            };
        }
        return label();
    });
}

module.exports = { get, label, labelAsync };
