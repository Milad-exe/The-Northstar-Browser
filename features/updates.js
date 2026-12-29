// checks GitHub releases, downloads in the background and installs on relaunch or quit
// needs a packaged build electron-updater supports (NSIS, AppImage, signed macOS)
// anything else just links to the release page
'use strict';
const { app, net, webContents } = require('electron');
const log = require('./log');

const REPO = 'Milad-exe/The-Northstar-Browser';
const FEED = `https://api.github.com/repos/${REPO}/releases/latest`;
const TIMEOUT_MS = 8000;
const FIRST_CHECK_MS = 15 * 1000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

let windowManager = null;
let updater = null;
let timer = null;
// idle | checking | current | downloading | ready | available | error
// available = there's a newer one but we can't install it ourselves
let state = { status: 'idle' };

// "v1.2.10-beta.1" -> [1, 2, 10]
function parseVersion(v) {
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// 1, 0 or -1, also 0 if it can't be parsed
function compareVersions(a, b) {
    const x = parseVersion(a), y = parseVersion(b);
    if (!x || !y)
        return 0;
    for (let i = 0; i < 3; i++) {
        if (x[i] !== y[i])
            return x[i] > y[i] ? 1 : -1;
    }
    return 0;
}

function snapshot() {
    return { ...state, current: app.getVersion(), canInstall: canSelfUpdate(), auto: autoEnabled() };
}
function setState(next) {
    state = { ...next };
    const s = snapshot();
    for (const wc of webContents.getAllWebContents()) {
        try { wc.send('update-state', s); }
        catch (e) { log.debug('updates', 'broadcast', e); }
    }
}
function autoEnabled() {
    try { return windowManager?.persistence?.get('autoUpdate') !== false; }
    catch (e) { return true; }
}

// macOS won't apply an update to an unsigned app
function canSelfUpdate() {
    // NORTHSTAR_UPDATE_FEED also works in a dev run, for testing
    if (process.env.NORTHSTAR_UPDATE_FEED)
        return true;
    if (!app.isPackaged || process.env.NORTHSTAR_TEST)
        return false;
    if (process.platform === 'win32')
        return true;
    if (process.platform === 'linux')
        return !!process.env.APPIMAGE;
    if (process.platform === 'darwin')
        return !state.macUnsigned;
    return false;
}

function getUpdater() {
    if (updater)
        return updater;
    const { autoUpdater } = require('electron-updater');
    // its own session crashed the main process on the first request if an MV3 blocker was installed
    // so use the default one
    try { autoUpdater.httpExecutor.cachedSession = require('electron').session.defaultSession; }
    catch (e) { log.warn('updates', 'could not put update checks on the default session', e); }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    // for testing, e.g. http://host/dir with a latest.yml and the installer in it
    if (process.env.NORTHSTAR_UPDATE_FEED) {
        // a dev run reads its feed from this file, put it in the profile and not the repo
        const cfg = require('path').join(app.getPath('userData'), 'dev-app-update.yml');
        require('fs').writeFileSync(cfg, `provider: generic
url: ${process.env.NORTHSTAR_UPDATE_FEED}
updaterCacheDirName: northstar-updater-dev
`);
        autoUpdater.forceDevUpdateConfig = true;
        autoUpdater.updateConfigPath = cfg;
    }
    autoUpdater.logger = {
        info: (m) => log.debug('updates', String(m)),
        warn: (m) => log.warn('updates', String(m)),
        error: (m) => log.warn('updates', String(m)),
        debug: (m) => log.debug('updates', String(m)),
    };
    const notes = (info) => {
        const n = info?.releaseNotes;
        if (typeof n === 'string') return n.replace(/<[^>]+>/g, '').slice(0, 2000);
        if (Array.isArray(n)) return n.map(x => x?.note || '').join('\n').replace(/<[^>]+>/g, '').slice(0, 2000);
        return '';
    };
    autoUpdater.on('checking-for-update', () => setState({ status: 'checking' }));
    autoUpdater.on('update-not-available', () => setState({ status: 'current', checkedAt: Date.now() }));
    autoUpdater.on('update-available', (info) => setState({ status: 'downloading', latest: info?.version, percent: 0, notes: notes(info) }));
    autoUpdater.on('download-progress', (p) => setState({ ...state, status: 'downloading', percent: Math.round(p?.percent || 0) }));
    autoUpdater.on('update-downloaded', (info) => {
        log.info('updates', `downloaded ${info?.version}; installs on relaunch or quit`);
        setState({ status: 'ready', latest: info?.version, notes: notes(info) });
    });
    autoUpdater.on('error', (e) => {
        const msg = e?.message || String(e);
        // unsigned, so don't try again and link to the release page
        if (process.platform === 'darwin' && /code signature|not signed|Could not get code signature/i.test(msg))
            state.macUnsigned = true;
        log.warn('updates', 'update failed', e);
        setState({ status: 'error', error: 'The update could not be downloaded. Try again later.' });
    });
    updater = autoUpdater;
    return updater;
}

function fetchJson(url) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
        const request = net.request({ url, method: 'GET' });
        request.setHeader('Accept', 'application/vnd.github+json');
        request.setHeader('User-Agent', `Northstar/${app.getVersion()}`);
        const t = setTimeout(() => {
            done(reject, new Error('update check timed out'));
            try { request.abort(); } catch (e) { log.debug('updates', 'abort', e); }
        }, TIMEOUT_MS);
        request.on('response', (response) => {
            const chunks = [];
            response.on('data', (c) => chunks.push(c));
            response.on('end', () => {
                clearTimeout(t);
                if (response.statusCode === 404) return done(reject, new Error('no releases published'));
                if (response.statusCode >= 400) return done(reject, new Error(`update feed returned ${response.statusCode}`));
                try { done(resolve, JSON.parse(Buffer.concat(chunks).toString('utf-8'))); }
                catch (e) { done(reject, e); }
            });
        });
        request.on('error', (e) => { clearTimeout(t); done(reject, e); });
        request.end();
    });
}

async function checkFeed() {
    const current = app.getVersion();
    setState({ status: 'checking' });
    try {
        const release = await fetchJson(FEED);
        const latest = String(release?.tag_name || release?.name || '').replace(/^v/i, '');
        if (!parseVersion(latest)) {
            setState({ status: 'error', error: 'Could not read the latest version.' });
            return snapshot();
        }
        const newer = compareVersions(latest, current) > 0;
        log.info('updates', `checked: running ${current}, latest ${latest}`);
        setState(newer
            ? { status: 'available', latest, url: release?.html_url || `https://github.com/${REPO}/releases`, notes: typeof release?.body === 'string' ? release.body.slice(0, 2000) : '' }
            : { status: 'current', checkedAt: Date.now() });
    }
    catch (e) {
        log.warn('updates', 'update check failed', e);
        setState({ status: 'error', error: 'Could not reach the update server. Check your connection and try again.' });
    }
    return snapshot();
}

// doesn't start another check while a download is running or finished
async function check() {
    if (state.status === 'downloading' || state.status === 'ready' || state.status === 'checking')
        return snapshot();
    if (!canSelfUpdate())
        return checkFeed();
    try { await getUpdater().checkForUpdates(); }
    catch (e) {
        log.warn('updates', 'check failed', e);
        setState({ status: 'error', error: 'Could not reach the update server. Check your connection and try again.' });
    }
    return snapshot();
}

function install() {
    if (state.status !== 'ready' || !updater)
        return false;
    log.info('updates', `relaunching to install ${state.latest}`);
    // keep all tabs, whatever the startup setting is. main.js clears it again
    try { windowManager?.persistence?.set('restoreAfterUpdate', true); }
    catch (e) { log.warn('updates', 'could not keep the session for the relaunch', e); }
    // let the normal quit save the session first
    setImmediate(() => {
        try { updater.quitAndInstall(true, true); }
        catch (e) { log.error('updates', 'could not install the update', e); setState({ status: 'error', error: 'The update could not be installed.' }); }
    });
    return true;
}

function start(manager) {
    windowManager = manager;
    if (timer) return;
    const checkIfEnabled = () => { if (autoEnabled()) check().catch((e) => log.debug('updates', 'checkIfEnabled', e)); };
    setTimeout(checkIfEnabled, FIRST_CHECK_MS);
    timer = setInterval(checkIfEnabled, CHECK_EVERY_MS);
    if (timer.unref) timer.unref();
}

module.exports = { start, check, install, state: snapshot, compareVersions, parseVersion, REPO };
