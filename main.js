// main process entry point. handlers live in ipc/, everything else in features/
// goes first so 'main' marks when our code started running
const startupTrace = require('./features/startup-trace');
startupTrace.mark('main');
const { app, ipcMain, session, BrowserWindow, Menu, webContents, nativeTheme, screen } = require('electron');
const path = require('path');
const UserAgent = require('./features/user-agent');
// log and keep going, one late callback on a destroyed window shouldn't take the browser down
const log = require('./features/log');
process.on('uncaughtException', (err) => {
    // the process that launched us is gone, and logging this would write to the same broken pipe
    if (err && err.code === 'EPIPE')
        return;
    log.error('main', 'uncaught exception (survived)', err);
});
process.on('unhandledRejection', (reason) => {
    log.error('main', 'unhandled rejection (survived)', reason);
});
// has to match build.appId and be set before any window, otherwise the taskbar won't group us under
// the installed shortcut
// source runs get their own id, or Windows draws the installed app's icon on the dev window
if (process.platform === 'win32') {
    app.setAppUserModelId(app.isPackaged ? 'com.northstar.browser' : 'com.northstar.browser.dev');
}
// --remote-debugging-port would hand every tab to whoever connects, saved passwords included
// source runs still need it for the smoke and e2e tests
if (app.isPackaged && ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address']
    .some((s) => app.commandLine.hasSwitch(s))) {
    log.warn('main', 'refusing to start with a remote-debugging switch in a packaged build');
    app.exit(1);
}
// two processes on one profile fight over the cache locks: the disk cache gets turned off and
// service workers fail to start
// --user-data-dir gets its own lock, the e2e tests rely on that
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    // usually means the installed app is still open, and without this dev just seems to do nothing
    if (process.argv.includes('--dev')) {
        // eslint-disable-next-line no-console
        console.error('\n[dev] Northstar is already running (probably the installed app).\n' +
            '      Close it, then run `npm run dev` again — the dev build shares your\n' +
            '      real profile and can only run as the single instance.\n');
    }
    app.quit();
}
// node exits on SIGTERM/SIGINT w/o firing before-quit, which is where the session gets saved
// the flag stops a second signal from restarting the teardown
let quittingBySignal = false;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    try {
        process.on(sig, () => {
            if (quittingBySignal)
                return;
            quittingBySignal = true;
            try { app.quit(); }
            catch (e) { process.exit(0); }
        });
    }
    catch (e) { log.debug('main', 'signal handler', e); }
}
// only for the instance that owns the profile, both read files it writes
const sessionRecovery = require('./features/session-recovery');
if (gotSingleInstanceLock) {
    if (app.isPackaged || process.env.NORTHSTAR_RECOVERY === '1')
        require('./features/crash-notes').start({ app, crashReporter: require('electron').crashReporter });
    sessionRecovery.start(app);
}
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// already the default, set here so an Electron upgrade can't quietly turn it off
app.commandLine.appendSwitch('enable-quic');
// stops the keychain prompt on every launch of an unsigned mac build, our own passwords go through
// features/encryption.js
if (process.platform === 'darwin')
    app.commandLine.appendSwitch('use-mock-keychain');
// FedCM: Electron has no account chooser for it, so Google sign-in hangs forever, w/o it the popup
// flow is used
// media router: scans the LAN for cast devices at startup, which pops a permission prompt on macOS
// 15+
// merged with any --disable-features from the command line, appending would replace them
{
    const own = ['FedCm', 'MediaRouter', 'DialMediaRouteProvider', 'CastMediaRouteProvider', 'GlobalMediaControlsCastStartStop'];
    const given = String(app.commandLine.getSwitchValue('disable-features') || '').split(',').map(f => f.trim()).filter(Boolean);
    app.commandLine.appendSwitch('disable-features', [...new Set([...given, ...own])].join(','));
}
// prefetching starts a spare page process, and if an extension worker picks it up the whole browser
// crashes
// "Unsuitable process reused for site", seen on Electron 38.8.6
{
    const own = 'PrefetchUseContentRefactor:start_spare_renderer/false';
    const given = app.commandLine.getSwitchValue('enable-features');
    app.commandLine.appendSwitch('enable-features', given ? `${given},${own}` : own);
}
app.userAgentFallback = UserAgent.generate();
// has to run before 'ready'
require('./features/gpu-pref').applyAtStartup();
const WindowManager = require('./features/window-manager');
const focusMode = require('./features/focus-mode');
const adBlocker = require('./features/ad-blocker');
const privacy = require('./features/privacy');
const permissionPrompt = require('./features/permission-prompt');
const permissionUI = require('./features/permission-ui');
const privateSessions = require('./features/private-session');
const downloadManager = require('./features/download-manager');
const appIcon = require('./features/app-icon');
const themeRuntime = require('./features/theme-runtime');
const extensionManager = require('./features/extensions');
const ipcRegistrar = require('./ipc');
const certErrors = require('./features/cert-errors');
const defaultBrowser = require('./features/default-browser');
startupTrace.mark('modules');
class Northstar {
    windowManager;
    constructor() {
        this.windowManager = new WindowManager();
        this.registerIpc();
        this.initApp();
        // test hook, unpackaged builds only so a release can't expose it even with the env var set
        if (process.env.NORTHSTAR_TEST === '1' && !app.isPackaged) {
            global.__northstarTest = {
                windowManager: this.windowManager, focusMode, privacy, adBlocker,
                containers: require('./features/containers'),
                spaces: require('./features/spaces'),
                encryption: require('./features/encryption'),
                searchEngines: require('./features/search-engines'),
                zoom: require('./features/zoom'),
                siteStyles: require('./features/site-styles'),
                spaceLock: require('./features/space-lock'),
                tabMove: require('./features/tab-move'),
                defaultBrowser,
                certErrors,
                updates: require('./features/updates'),
                i18n: require('./features/i18n'),
                userData: require('./features/user-data'),
                history: require('./features/history'),
                tabContextMenu: require('./features/tab-context-menu'),
                log,
            };
        }
    }
    registerIpc() {
        const deps = {
            windowManager: this.windowManager,
            webContents,
            BrowserWindow,
            screen,
            nativeTheme,
            app,
            focusMode,
        };
        ipcRegistrar.registerAll(ipcMain, deps);
        // lives in features/, so registerAll doesn't pick it up
        permissionUI.register(ipcMain, deps);
        startupTrace.mark('ipc');
    }
    // order matters here
    initApp() {
        this._initLinkIntake();
        app.whenReady().then(async () => {
            startupTrace.mark('ready');
            this._applyLook();
            this._loadWidevine();
            this._installMenuAndSpellcheck();
            this._secureDefaultSession();
            this._openFirstWindow();
            this._scheduleStartupChecks();
            if (process.argv.includes('--dev'))
                this._watchRendererForDev();
            this._setupExtensions();
            this._handleAppActivation();
        });
        this._handleQuit();
    }
    // runs before ready
    _initLinkIntake() {
        // shows our own certificate warning page instead of the generic network error
        certErrors.register(app);
        // links from the OS: open-url on macOS, argv on Windows and Linux
        // don't call registerProtocols() here, macOS would ask to change the default browser on
        // every launch
        try {
            defaultBrowser.init(this.windowManager);
        }
        catch (e) {
            log.warn('main', 'link intake setup failed', e);
        }
    }
    _applyLook() {
        // settings get decrypted before ready, when the Windows secure store can't wrap a key yet
        require('./features/encryption').upgradeProtection();
        // also migrates an old theme on first run
        themeRuntime.bind({ windowManager: this.windowManager, spaces: require('./features/spaces') });
        const savedTheme = this.windowManager.persistence.get('theme');
        // native widgets (scrollbars, pickers) follow this
        nativeTheme.themeSource = themeRuntime.globalMode() === 'light' ? 'light' : 'dark';
        // set early and always, otherwise the dock shows the bundle's icon until Widevine has
        // loaded
        // the bundle icon still flashes before 'ready', can't fix that from here
        appIcon.apply(savedTheme || 'default', this.windowManager);
        app.on('web-contents-created', (_ev, wc) => themeRuntime.attach(wc));
    }
    _loadWidevine() {
        // needed for DRM video (Netflix, Spotify), does nothing on a plain Electron build
        // not awaited, it can take up to a second and only matters once something plays
        try {
            const { components } = require('electron');
            if (components && components.whenReady) {
                components.whenReady()
                    .then(() => log.debug('main', 'Widevine components ready'))
                    .catch((e) => log.warn('main', 'Widevine components load failed', e));
            }
        }
        catch (e) {
            log.warn('main', 'Widevine components load failed', e);
        }
    }
    _installMenuAndSpellcheck() {
        // on Windows and Linux it stays hidden until Alt is pressed
        try { require('./features/app-menu').install(this.windowManager); }
        catch (e) { log.warn('main', 'app-menu', e); }
        try { require('./features/spellcheck').init(this.windowManager.persistence); }
        catch (e) { log.warn('main', 'spell check', e); }
    }
    // has to run before any window is created
    _secureDefaultSession() {
        // not awaited, parsing ~250k rules would hold up the first window. shouldBlock() returns
        // false until it's done
        adBlocker.init().catch((e) => log.warn('main', 'ad blocker init failed', e));
        privacy.setup(session.defaultSession);
        // don't force a DoH provider, it bypasses a VPN's own DNS and video CDNs then reset the
        // connection
        // 'automatic' still upgrades when the system resolver supports it
        try {
            app.configureHostResolver({ secureDnsMode: 'automatic' });
        }
        catch (e) { log.debug('main', 'secure DNS', e); }
        // private tabs attach their own handler, see createTabSession in private-session.js
        downloadManager.attach(session.defaultSession);
        // Google and Cloudflare check that the JS environment matches the user agent
        session.defaultSession.registerPreloadScript({
            type: 'frame',
            id: 'chrome-spoof',
            filePath: path.join(__dirname, 'preload/chrome-spoof.js'),
        });
        session.defaultSession.registerPreloadScript({
            type: 'frame',
            id: 'ad-block-cosmetic',
            filePath: path.join(__dirname, 'preload/ad-block-cosmetic.js'),
        });
        permissionPrompt.attach(session.defaultSession);
    }
    _openFirstWindow() {
        // open in the space the tabs were saved in, so they get restored into the right one
        let startSpace = '1';
        try { startSpace = String(this.windowManager.persistence.loadState()?.profile || '1'); }
        catch (e) { log.debug('main', 'start space', e); }
        // delayed since the label runs `git status` in a source checkout (~100 ms)
        setTimeout(() => {
            require('./features/build-info').labelAsync()
                .then((label) => log.info('main', label))
                .catch((e) => log.debug('main', 'build-info', e));
        }, 4000);
        startupTrace.mark('window');
        // started from a site app's shortcut, so open just that app
        const siteApps = require('./features/site-apps');
        if (siteApps.bind(this.windowManager) && siteApps.openFromArgv())
            return;
        this.windowManager.createWindow(800, 600, { space: startSpace });
        // one-shot flag from an update relaunch, the tabs are back so clear it
        try { if (this.windowManager.persistence.get('restoreAfterUpdate')) this.windowManager.persistence.set('restoreAfterUpdate', false); }
        catch (e) { log.warn('main', 'could not clear the update-restore flag', e); }
    }
    // delayed until the first window has settled
    _scheduleStartupChecks() {
        // first launch only, and only if there's another browser to import from
        setTimeout(() => {
            try {
                const p = this.windowManager.persistence;
                if (p.get('importPrompted'))
                    return;
                const importer = require('./features/import');
                if (importer.detectSources().length) {
                    const windowRecord = this.windowManager.getPrimaryWindow();
                    if (windowRecord?.window && !windowRecord.window.isDestroyed())
                        require('./ipc/import-wizard').openFirstRun(windowRecord);
                }
                p.set('importPrompted', true);
            }
            catch (e) { log.debug('main', 'import prompt', e); }
        }, 1400);
        // public Wi-Fi that needs a sign-in, also checked when a page fails to load
        setTimeout(() => {
            try {
                const captivePortal = require('./features/captive-portal');
                captivePortal.check((loginUrl) => {
                    const windowRecord = this.windowManager.getPrimaryWindow && this.windowManager.getPrimaryWindow();
                    if (windowRecord && windowRecord.tabs)
                        windowRecord.tabs.openCaptivePortalSignIn(loginUrl);
                });
            }
            catch (e) { log.debug('main', 'captive portal check', e); }
        }, 2500);
        // after the tabs are back, or it'd delete the sessions they're about to use
        setTimeout(() => {
            try {
                const containers = require('./features/containers');
                const active = new Set();
                for (const windowRecord of this.windowManager.windows.values())
                    for (const { container } of windowRecord.tabs?.records?.values() || [])
                        if (container)
                            active.add(container);
                containers.removeUnused(active);
            }
            catch (e) { log.debug('main', 'container cleanup', e); }
        }, 6000);
    }
    _watchRendererForDev() {
        // the chrome only swaps its CSS, a full reload would lose the tab strip's state
        const fs = require('fs');
        let reloadTimer = null;
        // on Windows fs.watch also fires when a file is just read, so opening a panel would reload
        // everything
        // check the mtime moved since launch and since we last saw it
        const devStartedAt = Date.now();
        const SETTLE_MS = 1800;
        const seenMtime = new Map();
        try {
            fs.watch(path.join(__dirname, 'renderer'), { recursive: true }, (_e, rel) => {
                if (!rel || Date.now() - devStartedAt < SETTLE_MS)
                    return;
                const p = String(rel).split(path.sep).join('/');
                if (!/\.(js|html|css)$/.test(p))
                    return;
                let mtime = 0;
                try { mtime = fs.statSync(path.join(__dirname, 'renderer', rel)).mtimeMs; }
                catch { return; } // temp file, already gone
                const prev = seenMtime.get(rel) || 0;
                seenMtime.set(rel, mtime);
                if (mtime <= prev || mtime < devStartedAt)
                    return; // only read, not written
                clearTimeout(reloadTimer);
                reloadTimer = setTimeout(() => {
                    const { isFrameAlive } = require('./features/wc-ready');
                    for (const wc of webContents.getAllWebContents()) {
                        if (!isFrameAlive(wc))
                            continue;
                        const url = wc.getURL();
                        if (!url.startsWith('file://'))
                            continue;
                        if (url.includes('/Browser/index.html')) {
                            wc.executeJavaScript(`document.querySelectorAll('link[rel=stylesheet]').forEach(l=>{const u=new URL(l.href);u.searchParams.set('t',Date.now());l.href=u.toString();})`).catch((e) => log.warn('main', 'dev CSS hot-swap failed', e));
                        }
                        else {
                            wc.reloadIgnoringCache();
                        }
                    }
                }, 300);
            });
        }
        catch (e) { log.debug('main', 'dev live reload', e); }
    }
    // runs after the first window so it can't slow down startup
    _setupExtensions() {
        // tabs opened before this finishes get registered once it's ready
        extensionManager.setup(session.defaultSession, this.windowManager)
            .catch((e) => log.warn('main', 'extension setup failed', e));
    }
    _handleAppActivation() {
        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                this.windowManager.createWindow();
            }
        });
        // a second launch gets forwarded here by the single-instance lock, so these flags reach the
        // running app
        if (process.platform === 'win32') {
            try {
                const pre = process.defaultApp ? `"${app.getAppPath()}" ` : '';
                app.setUserTasks([
                    { program: process.execPath, arguments: pre + '--new-window', iconPath: process.execPath, iconIndex: 0, title: 'New window', description: 'Open a new window' },
                    { program: process.execPath, arguments: pre + '--new-private-window', iconPath: process.execPath, iconIndex: 0, title: 'New private window', description: 'Open a new private window' },
                ]);
            }
            catch (e) { log.warn('main', 'jump list tasks', e); }
        }
        app.on('second-instance', (_e, argv) => {
            if (require('./features/site-apps').appIdIn(argv))
                return;
            if (argv.includes('--new-window') || argv.includes('--new-private-window')) {
                try { this.windowManager.createWindow(1000, 700, argv.includes('--new-private-window') ? { private: true } : {}); }
                catch (e) { log.warn('main', 'jump list window', e); }
                return;
            }
            try {
                const primary = this.windowManager.getPrimaryWindow();
                const win = primary?.window;
                if (win && !win.isDestroyed()) {
                    if (win.isMinimized())
                        win.restore();
                    win.show();
                    win.focus();
                }
                else {
                    this.windowManager.createWindow();
                }
            }
            catch {
                try {
                    this.windowManager.createWindow();
                }
                catch (e) { log.debug('main', 'open a window on activate', e); }
            }
        });
    }
    _handleQuit() {
        app.on('before-quit', () => {
            // has to be sync, the windows are about to close
            try {
                this.windowManager.savePrimaryState();
            }
            catch (e) { log.debug('main', 'save the session on quit', e); }
            try {
                this.windowManager.getAllWindows().forEach(w => {
                    if (w?.tabs)
                        w.tabs.allowClose = true;
                });
            }
            catch (e) { log.debug('main', 'let windows close on quit', e); }
            // covers private tabs still open when quitting
            try {
                privateSessions.wipeAll();
            }
            catch (e) { log.debug('main', 'wipe private sessions on quit', e); }
        });
        app.on('window-all-closed', () => {
            if (process.platform !== 'darwin')
                app.quit();
        });
    }
}
if (gotSingleInstanceLock) {
    new Northstar();
}
