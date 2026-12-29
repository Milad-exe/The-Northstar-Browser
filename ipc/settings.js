// what a setting does when it changes goes in onSetting (see registerLiveSettings
// below), not in settings-set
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
const PRIVACY_KEYS = [
    'adBlockEnabled', 'blockThirdPartyCookies', 'httpsUpgrade',
    'stripTrackingParams', 'privacySignals', 'trimReferrer',
];
// signs out everywhere in this container
async function clearSiteData(jar) {
    await jar.clearStorageData({
        storages: ['cookies', 'localstorage', 'indexdb', 'websql',
            'serviceworkers', 'cachestorage', 'filesystem', 'shadercache'],
    });
    await jar.clearAuthCache();
}
function register(ipcMain, { windowManager, webContents, nativeTheme, app, focusMode }) {
    focusMode.setShortformEnabled(windowManager, !!windowManager.persistence.get('blockShortform'));
    PRIVACY_KEYS.forEach(k => privacy.setConfig(k, windowManager.persistence.get(k)));
    // our own pages only
    const isTrusted = (e, channel) => {
        if (isTrustedInternalSender(e.sender))
            return true;
        log.warn('settings', `blocked ${channel} from untrusted sender`);
        return false;
    };
    const withEngines = (s) => {
        s.engines = searchEngines.all();
        // the chrome draws its labels during startup, so send them along
        s.i18n = { locale: i18n.currentLocale(), catalogue: i18n.catalogue() };
        return s;
    };
    ipcMain.handle('settings-get', () => {
        const s = withEngines(windowManager.persistence.getAll());
        s._version = app.getVersion();
        return s;
    });
    // shortcut hints for the chrome's own menus
    let commandHints = null;
    // has to run before any window binds its shortcuts
    try { commands.setOverrides(windowManager.persistence.get('customShortcuts')); }
    catch (e) { log.warn('settings', 'custom shortcuts', e); }
    ipcMain.handle('shortcuts-sheet', () => commands.shortcutSheet());
    // so the keys being recorded don't also run commands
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
        // some of it was invalid, save only the good part
        if (JSON.stringify(kept) !== JSON.stringify(value))
            windowManager.persistence.set('customShortcuts', kept);
    });
    const chromeCommandHints = () => {
        commandHints ??= Object.fromEntries(commands.commandIds().map((id) => [id, commands.accelerator(id)]));
        return commandHints;
    };
    // preloads read this at startup
    ipcMain.on('settings-get-sync', (_e) => {
        const s = withEngines(windowManager.persistence.getAll());
        s.commandHints = chromeCommandHints();
        _e.returnValue = s;
    });
    // overlay panels need their labels before the first paint, so it has to be sync
    ipcMain.on('i18n-sync', (_e) => {
        _e.returnValue = { locale: i18n.currentLocale(), catalogue: i18n.catalogue() };
    });
    ipcMain.handle('i18n:locales', () => i18n.locales());
    ipcMain.handle('i18n:set', (_e, id) => {
        if (!isTrusted(_e, 'i18n:set')) return i18n.currentLocale();
        const resolved = i18n.setLanguage(id);
        webContents.getAllWebContents().forEach(wc => {
            try { wc.send('language-changed', { locale: resolved, catalogue: i18n.catalogue() }); }
            catch (e) { log.debug('settings', 'language broadcast', e); }
        });
        return resolved;
    });
    ipcMain.handle('zoom:list', () => zoom.all());
    ipcMain.handle('zoom:clear', (_e, origin) => {
        if (!isTrusted(_e, 'zoom:clear')) return false;
        zoom.clear(origin || null);
        windowManager.getAllWindows().forEach(w => {
            w.tabs?.records?.forEach(({ view: tab }, idx) => {
                const url = w.tabs.tab(idx)?.url || '';
                if (!origin || zoom.originOf(url) === origin)
                    zoom.apply(tab.webContents, url);
            });
        });
        return true;
    });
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
    ipcMain.handle('settings-set', (_e, key, value) => {
        // a web page must not be able to change settings, even if it somehow got the bridge
        if (!isTrustedInternalSender(_e.sender)) {
            log.warn('settings', 'blocked settings-set from untrusted sender');
            return false;
        }
        windowManager.persistence.set(key, value);
        settingsBus.emit(key, value, { sender: _e.sender });
        return true;
    });
    // what this run started with, so Settings can tell a restart is needed
    if (!windowManager.persistence._loadFailed)
        gpuPref.sync(windowManager.persistence.get('hardwareAcceleration') !== false);
    ipcMain.handle('gpu:launched-with', () => gpuPref.launchedWith());
    ipcMain.handle('app:relaunch', (e) => {
        if (!isTrustedInternalSender(e.sender)) {
            log.warn('settings', 'blocked app:relaunch from untrusted sender');
            return false;
        }
        // same one-shot flag an update relaunch uses, brings the tabs back
        // whatever the startup setting says
        try { windowManager.persistence.set('restoreAfterUpdate', true); }
        catch (err) { log.warn('settings', 'could not keep the session for the relaunch', err); }
        setImmediate(() => {
            app.relaunch();
            app.quit();
        });
        return true;
    });
    ipcMain.handle('privacy-get-stats', () => privacy.getStats());
    // only clears the space it's showing
    ipcMain.handle('settings-clear-history', async (_e) => {
        if (!isTrusted(_e, 'settings-clear-history'))
            return false;
        const spaceId = windowManager.spaceIdOf(_e.sender);
        const cleared = await windowManager.historyFor(spaceId).clearHistory();
        if (cleared)
            lifecycle.emit('history-removed', { allHistory: true, urls: [], spaceId });
        return cleared;
    });
    // covers every space. cookies, cache and site data can't be limited to a time range, so
    // they get cleared completely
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
    // section is optional, e.g. 'passwords'
    ipcMain.handle('open-settings-tab', (_e, section) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        windowRecord?.shortcuts?.openPage('settings', typeof section === 'string' && section ? section : null);
    });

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
    ipcMain.on('toggle-bookmark-bar', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            windowRecord.window.webContents.send('toggle-bookmark-bar');
    });
    // e.g. the bookmark bar was shown or hidden
    ipcMain.on('chrome-height-changed', (_e, height) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord?.tabs) {
            windowRecord.tabs.bookmarkBarHeight = height;
            windowRecord.tabs.resizeAllTabs();
        }
    });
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

// runs after the value is saved
function registerLiveSettings({ windowManager, webContents, focusMode }) {
    const sendToChromes = (channel, payload) => windowManager.getAllWindows().forEach(w => {
        try { w.window.webContents.send(channel, payload); }
        catch (e) { log.debug('settings', 'settings-set', e); }
    });
    onSetting('appearance', (value) => themeRuntime.onAppearanceSet(value));
    // already saved at this point, this call does the reflow
    onSetting('tabBarSide', (value) => windowManager.setTabBarSide(value));
    onSetting('utilityBar', (value) => sendToChromes('utility-bar-changed', value));
    onSetting('searchEngine', (value) => sendToChromes('search-engine-changed', value));
    onSetting('searchSuggestions', (value) => sendToChromes('search-suggestions-changed', !!value));
    onSetting('persistAllTabs', (_value, { sender }) => {
        const windowRecord = windowManager.getWindowByWebContents(sender);
        if (!windowRecord?.tabs)
            return;
        try { windowRecord.tabs.saveStateDebounced(); }
        catch (e) { log.debug('settings', 'settings-set', e); }
    });
    // only applies after a restart
    onSetting('hardwareAcceleration', (value) => gpuPref.save(value !== false));
    onSetting('blockShortform', (value) => focusMode.setShortformEnabled(windowManager, !!value));
    onSetting(['historyDays', 'historyMaxEntries'], () => History.setRetention({
        maxDays: windowManager.persistence.get('historyDays'),
        maxEntries: windowManager.persistence.get('historyMaxEntries'),
    }));
    onSetting(PRIVACY_KEYS, (value, { key }) => {
        privacy.setConfig(key, value);
        // the element-hiding preload needs telling too
        if (key !== 'adBlockEnabled')
            return;
        webContents.getAllWebContents().forEach(wc => {
            try { wc.send('adblock-set-enabled', !!value); }
            catch (e) { log.debug('settings', 'settings-set', e); }
        });
    });
}


module.exports = { register };