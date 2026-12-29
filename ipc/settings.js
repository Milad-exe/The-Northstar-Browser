/**
 * IPC handlers — settings, focus mode, window controls, and chrome layout.
 *
 * Also handles: bookmark bar visibility toggle, chrome height reporting
 * (tab resize) and overlay open/close (collapse/restore tab views).
 *
 * A setting's live effect is an onSetting registration (registerLiveSettings
 * below, or next to its owner), not a branch in settings-set.
 */
const log = require('../features/log');
const lifecycle = require('../features/lifecycle');
const { loginWithGoogle } = require('../features/google-auth');
const privacy = require('../features/privacy');
const searchEngines = require('../features/search-engines');
const i18n = require('../features/i18n');
const History = require('../features/history');
const zoom = require('../features/zoom');
const appIcon = require('../features/app-icon');
const themeRuntime = require('../features/theme-runtime');
const { isTrustedInternalSender } = require('../features/ipc-guard');
const gpuPref = require('../features/gpu-pref');
const spaces = require('../features/spaces');
const commands = require('../features/commands');
const settingsBus = require('../features/settings-bus');
const { onSetting } = settingsBus;
// Privacy / tracking-protection settings routed through the privacy orchestrator.
const PRIVACY_KEYS = [
    'adBlockEnabled', 'blockThirdPartyCookies', 'httpsUpgrade',
    'stripTrackingParams', 'privacySignals', 'trimReferrer',
];
/** Sign one cookie jar out of everything and drop what sites stored in it. */
async function clearSiteData(jar) {
    await jar.clearStorageData({
        storages: ['cookies', 'localstorage', 'indexdb', 'websql',
            'serviceworkers', 'cachestorage', 'filesystem', 'shadercache'],
    });
    await jar.clearAuthCache();
}
function register(ipcMain, { windowManager, webContents, nativeTheme, app, focusMode }) {
    focusMode.setShortformEnabled(windowManager, !!windowManager.persistence.get('blockShortform'));
    // Seed every privacy layer from persisted settings (defaults are maximal).
    PRIVACY_KEYS.forEach(k => privacy.setConfig(k, windowManager.persistence.get(k)));
    // Configuration-mutating handlers answer only the app's own internal pages.
    const isTrusted = (e, channel) => {
        if (isTrustedInternalSender(e.sender))
            return true;
        log.warn('settings', `blocked ${channel} from untrusted sender`);
        return false;
    };
    // ── Settings ──────────────────────────────────────────────────────────────
    // The renderer resolves typed text to a URL synchronously, so it needs the
    // engine list in the settings payload — built-ins included, so there is one
    // definition of them (features/search-engines.js) rather than a copy in the
    // omnibox.
    const withEngines = (s) => {
        s.engines = searchEngines.all();
        // The chrome paints its labels during startup, so the catalogue has to
        // travel with the settings rather than in a later round trip.
        s.i18n = { locale: i18n.currentLocale(), catalogue: i18n.catalogue() };
        return s;
    };
    ipcMain.handle('settings-get', () => {
        const s = withEngines(windowManager.persistence.getAll());
        s._version = app.getVersion();
        return s;
    });
    // The chrome's own menus show shortcut hints beside their rows; they read
    // them from the one command table (features/commands.js), resolved for this
    // platform, rather than writing the keys down a second time.
    let commandHints = null;
    // Your own keys apply before any window binds its shortcuts.
    try { commands.setOverrides(windowManager.persistence.get('customShortcuts')); }
    catch (e) { log.warn('settings', 'custom shortcuts', e); }
    // Settings › Shortcuts: what each command does, its keys and built-in keys.
    ipcMain.handle('shortcuts-sheet', () => commands.shortcutSheet());
    // While the sheet records a key, that page's keystrokes don't run commands.
    ipcMain.handle('shortcuts-recording', (e, on) => {
        const Shortcuts = require('../features/shortcuts');
        if (!require('../features/ipc-guard').isTrustedInternalSender(e.sender))
            return false;
        Shortcuts.recordingFrom = on ? e.sender.id : (Shortcuts.recordingFrom === e.sender.id ? 0 : Shortcuts.recordingFrom);
        if (on) e.sender.once('destroyed', () => { if (Shortcuts.recordingFrom === e.sender.id) Shortcuts.recordingFrom = 0; });
        return true;
    });
    onSetting('customShortcuts', (value) => {
        const kept = commands.setOverrides(value);
        commandHints = null;
        for (const w of windowManager.getAllWindows()) {
            try { w.shortcuts?.reloadShortcuts(); }
            catch (e) { log.warn('settings', 'rebind shortcuts', e); }
            try { w.window.webContents.send('command-hints-changed', chromeCommandHints()); }
            catch (e) { log.debug('settings', 'command hints', e); }
        }
        try { require('../features/app-menu').refresh?.(); }
        catch (e) { log.debug('settings', 'app menu refresh', e); }
        // Store only what was valid.
        if (JSON.stringify(kept) !== JSON.stringify(value))
            windowManager.persistence.set('customShortcuts', kept);
    });
    const chromeCommandHints = () => {
        commandHints ??= Object.fromEntries(commands.commandIds().map((id) => [id, commands.accelerator(id)]));
        return commandHints;
    };
    // Synchronous read used by preload scripts at startup
    ipcMain.on('settings-get-sync', (_e) => {
        const s = withEngines(windowManager.persistence.getAll());
        s.commandHints = chromeCommandHints();
        _e.returnValue = s;
    });
    // Just the catalogue, for overlay panels (preload/i18n-bridge.js). They
    // paint before an async round trip could land, and they have no reason to
    // see the rest of the settings.
    ipcMain.on('i18n-sync', (_e) => {
        _e.returnValue = { locale: i18n.currentLocale(), catalogue: i18n.catalogue() };
    });
    // ── Language ──────────────────────────────────────────────────────────────
    ipcMain.handle('i18n:locales', () => i18n.locales());
    ipcMain.handle('i18n:set', (_e, id) => {
        if (!isTrusted(_e, 'i18n:set')) return i18n.currentLocale();
        const resolved = i18n.setLanguage(id);
        // Every window re-reads its labels; the pages that own their own markup
        // localise on load.
        webContents.getAllWebContents().forEach(wc => {
            try { wc.send('language-changed', { locale: resolved, catalogue: i18n.catalogue() }); }
            catch (e) { log.debug('settings', 'language broadcast', e); }
        });
        return resolved;
    });
    // ── Per-site zoom ─────────────────────────────────────────────────────────
    ipcMain.handle('zoom:list', () => zoom.all());
    ipcMain.handle('zoom:clear', (_e, origin) => {
        if (!isTrusted(_e, 'zoom:clear')) return false;
        zoom.clear(origin || null);
        // Apply immediately to anything currently showing that origin.
        windowManager.getAllWindows().forEach(w => {
            w.tabs?.records?.forEach(({ view: tab }, idx) => {
                const url = w.tabs.tab(idx)?.url || '';
                if (!origin || zoom.originOf(url) === origin)
                    zoom.apply(tab.webContents, url);
            });
        });
        return true;
    });
    // ── Search engines ────────────────────────────────────────────────────────
    ipcMain.handle('engines:list', () => searchEngines.all());
    ipcMain.handle('engines:save', (_e, engine) => {
        if (!isTrusted(_e, 'engines:save')) return { ok: false };
        try {
            const saved = searchEngines.upsert(engine);
            broadcastEngines();
            return { ok: true, engine: saved };
        }
        catch (err) {
            return { ok: false, error: err?.message || 'Could not save that engine.' };
        }
    });
    ipcMain.handle('engines:remove', (_e, id) => {
        if (!isTrusted(_e, 'engines:remove')) return false;
        const removed = searchEngines.remove(id);
        if (removed)
            broadcastEngines();
        return removed;
    });
    function broadcastEngines() {
        const list = searchEngines.all();
        webContents.getAllWebContents().forEach(wc => {
            try { wc.send('engines-changed', list); }
            catch (e) { log.debug('settings', 'broadcastEngines', e); }
        });
    }
    registerLiveSettings({ windowManager, webContents, focusMode });
    // Trust check → persist → the setting's live effects (features/settings-bus.js).
    ipcMain.handle('settings-set', (_e, key, value) => {
        // Mutating persisted settings (search engine, privacy toggles, …) is a
        // trusted-surface action; a web page must not be able to reconfigure the
        // browser even if it somehow acquired the bridge.
        if (!isTrustedInternalSender(_e.sender)) {
            log.warn('settings', 'blocked settings-set from untrusted sender');
            return false;
        }
        windowManager.persistence.set(key, value);
        settingsBus.emit(key, value, { sender: _e.sender });
        return true;
    });
    // Graphics acceleration: what this run started with, so Settings can say
    // a relaunch is pending; and the relaunch itself.
    if (!windowManager.persistence._loadFailed)
        gpuPref.sync(windowManager.persistence.get('hardwareAcceleration') !== false);
    ipcMain.handle('gpu:launched-with', () => gpuPref.launchedWith());
    ipcMain.handle('app:relaunch', (e) => {
        if (!isTrustedInternalSender(e.sender)) {
            log.warn('settings', 'blocked app:relaunch from untrusted sender');
            return false;
        }
        // Every tab comes back, whatever the startup setting — the same
        // one-shot flag an update relaunch uses (cleared once restored).
        try { windowManager.persistence.set('restoreAfterUpdate', true); }
        catch (err) { log.warn('settings', 'could not keep the session for the relaunch', err); }
        setImmediate(() => {
            app.relaunch();
            app.quit();
        });
        return true;
    });
    // Live tracking-protection stats for the Privacy settings panel.
    ipcMain.handle('privacy-get-stats', () => privacy.getStats());
    // The History page's "Clear history": the Space it is showing.
    ipcMain.handle('settings-clear-history', async (_e) => {
        if (!isTrusted(_e, 'settings-clear-history'))
            return false;
        const spaceId = windowManager.spaceIdOf(_e.sender);
        const cleared = await windowManager.historyFor(spaceId).clearHistory();
        if (cleared)
            lifecycle.emit('history-removed', { allHistory: true, urls: [], spaceId });
        return cleared;
    });
    // Clear browsing data in every Space and Profile, across a time range.
    // Note: Electron can't scope cookies/cache/site-data to a time range, so
    // those clear entirely when selected; the range applies to history (pages
    // and searches) and the download list.
    ipcMain.handle('clear-browsing-data', async (_e, payload) => {
        if (!isTrustedInternalSender(_e.sender)) {
            log.warn('settings', 'blocked clear-browsing-data from untrusted sender');
            return { ok: false };
        }
        const downloadManager = require('../features/download-manager');
        const { range = 'all', types = {} } = payload || {};
        const SPANS = { hour: 3600e3, day: 864e5, week: 6048e5, month: 24192e5, all: Infinity };
        const span = SPANS[range] ?? Infinity;
        const since = span === Infinity ? 0 : Date.now() - span;
        const jars = spaces.allSessions();
        try {
            let ok = true;
            if (types.history) {
                ok = await windowManager.clearHistoryEverywhere(since);
                require('../features/session-recovery').forget();
            }
            if (types.downloads) {
                downloadManager.clearFinished();
            }
            if (types.cache)
                await Promise.all(jars.map(jar => jar.clearCache()));
            if (types.cookies)
                await Promise.all(jars.map(clearSiteData));
            return { ok };
        }
        catch (err) {
            log.error('settings', 'browsing data could not be cleared', err);
            return { ok: false, error: err.message };
        }
    });
    // section is optional ('passwords', 'extensions', …) — omitted opens the root.
    ipcMain.handle('open-settings-tab', (_e, section) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        windowRecord?.shortcuts?.openPage('settings', typeof section === 'string' && section ? section : null);
    });
    // The look's own channels (appearance-get / appearance-accent) are in
    // ipc/appearance.js.

    ipcMain.handle('google-login', async (_e, clientId, clientSecret) => {
        if (!isTrusted(_e, 'google-login')) return { success: false, error: 'blocked' };
        try {
            const data = await loginWithGoogle(clientId, clientSecret);
            return { success: true, data };
        }
        catch (err) {
            return { success: false, error: err.message };
        }
    });
    // ── Focus mode ─────────────────────────────────────────────────────────────
    ipcMain.handle('focus-mode-toggle', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        focusMode.toggle(windowRecord);
        return focusMode.isActive(windowRecord);
    });
    ipcMain.handle('focus-mode-get', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        return windowRecord ? focusMode.isActive(windowRecord) : false;
    });
    // ── Overlay (collapse / restore tab views) ────────────────────────────────
    ipcMain.on('overlay-open', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord?.tabs)
            windowRecord.tabs.collapseAllTabs();
    });
    ipcMain.on('overlay-close', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord?.tabs)
            windowRecord.tabs.restoreAllTabs();
    });
    // ── Bookmark bar chrome ───────────────────────────────────────────────────
    // Forward bookmark-bar toggle from any view (e.g. menu) to the chrome renderer
    ipcMain.on('toggle-bookmark-bar', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            windowRecord.window.webContents.send('toggle-bookmark-bar');
    });
    // Chrome renderer reports its height after the bookmark bar shows/hides
    ipcMain.on('chrome-height-changed', (_e, height) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord?.tabs) {
            windowRecord.tabs.bookmarkBarHeight = height;
            windowRecord.tabs.resizeAllTabs();
        }
    });
    // ── Window controls (minimize / maximize / close) ─────────────────────────
    ipcMain.handle('window-minimize', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            windowRecord.window.minimize();
    });
    ipcMain.handle('window-maximize', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        if (windowRecord.window.isMaximized())
            windowRecord.window.unmaximize();
        else
            windowRecord.window.maximize();
    });
    ipcMain.handle('window-close', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        if (windowRecord.tabs)
            windowRecord.tabs.allowClose = true;
        windowRecord.window.close();
    });
    ipcMain.handle('window-is-maximized', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        return windowRecord ? windowRecord.window.isMaximized() : false;
    });
}

/**
 * The live effects of settings changed from Settings (settings-set). Each runs
 * after the value is persisted.
 *
 * ORDER. These are registered in the order the branches of the old
 * settings-set if-chain ran: appearance → tabBarSide → utilityBar →
 * searchSuggestions → persistAllTabs → hardwareAcceleration → blockShortform →
 * historyDays/historyMaxEntries → privacy keys (adBlockEnabled then also
 * broadcasts). Each key has one handler today, so the order only matters if a
 * second handler is added for a key: it then runs after these. An owner may
 * move its registration next to its own code; keep it in this order if so.
 */
function registerLiveSettings({ windowManager, webContents, focusMode }) {
    const sendToChromes = (channel, payload) => windowManager.getAllWindows().forEach(w => {
        try { w.window.webContents.send(channel, payload); }
        catch (e) { log.debug('settings', 'settings-set', e); }
    });
    // The look (mode, accent, glow, tint): stored in its normal form, every
    // surface repainted, and the pickers told (features/theme-runtime.js).
    onSetting('appearance', (value) => themeRuntime.onAppearanceSet(value));
    // Switching sidebar ⇄ top strip reflows every window. One shared path for
    // the Settings toggle, the ⌘⇧S shortcut and the context menu. (Persistence
    // is already set; setTabBarSide re-sets the same value harmlessly and does
    // the reflow.)
    onSetting('tabBarSide', (value) => windowManager.setTabBarSide(value));
    // Chrome windows re-apply toolbar visibility live.
    onSetting('utilityBar', (value) => sendToChromes('utility-bar-changed', value));
    // Both take effect on the next keystroke, not the next launch.
    onSetting('searchEngine', (value) => sendToChromes('search-engine-changed', value));
    onSetting('searchSuggestions', (value) => sendToChromes('search-suggestions-changed', !!value));
    onSetting('persistAllTabs', (_value, { sender }) => {
        const windowRecord = windowManager.getWindowByWebContents(sender);
        if (!windowRecord?.tabs)
            return;
        try { windowRecord.tabs.saveStateDebounced(); }
        catch (e) { log.debug('settings', 'settings-set', e); }
    });
    // Takes effect on the next launch (features/gpu-pref.js).
    onSetting('hardwareAcceleration', (value) => gpuPref.save(value !== false));
    onSetting('blockShortform', (value) => focusMode.setShortformEnabled(windowManager, !!value));
    // Retention changes take effect on the next read, not the next restart.
    onSetting(['historyDays', 'historyMaxEntries'], () => History.setRetention({
        maxDays: windowManager.persistence.get('historyDays'),
        maxEntries: windowManager.persistence.get('historyMaxEntries'),
    }));
    onSetting(PRIVACY_KEYS, (value, { key }) => {
        privacy.setConfig(key, value);
        // Ad blocking also drives the cosmetic preload — broadcast so it can
        // inject / remove element-hiding CSS live.
        if (key !== 'adBlockEnabled')
            return;
        webContents.getAllWebContents().forEach(wc => {
            try { wc.send('adblock-set-enabled', !!value); }
            catch (e) { log.debug('settings', 'settings-set', e); }
        });
    });
}


module.exports = { register };