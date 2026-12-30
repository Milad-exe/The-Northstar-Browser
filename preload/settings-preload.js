const { contextBridge, ipcRenderer } = require('electron');
// Settings page only, any other page that ends up with this preload gets nothing
const IS_SETTINGS = location.protocol === 'file:' && /\/renderer\/Settings\/index\.html$/i.test(location.pathname);
const expose = (name, api) => { if (IS_SETTINGS) contextBridge.exposeInMainWorld(name, api); };
try {
    if (process.platform === 'darwin') {
        const mark = () => document.documentElement.setAttribute('data-vibrancy', 'true');
        if (document.documentElement)
            mark();
        else
            document.addEventListener('DOMContentLoaded', mark);
    }
}
catch (e) { }
try {
    const settings = ipcRenderer.sendSync('settings-get-sync');
    if (settings && settings.theme && settings.theme !== 'default') {
        const applyTheme = () => document.documentElement.setAttribute('data-theme', settings.theme);
        if (document.documentElement)
            applyTheme();
        else
            document.addEventListener('DOMContentLoaded', applyTheme);
    }
}
catch (e) { }
ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default') {
        document.documentElement.setAttribute('data-theme', theme);
    }
    else {
        document.documentElement.removeAttribute('data-theme');
    }
});
// w/o an answer main thinks the page hangs and offers to stop it
ipcRenderer.on('ns:ping', (_e, n) => ipcRenderer.send('ns:pong', n));
expose('northstarSettings', {
    get: () => ipcRenderer.invoke('settings-get'),
    set: (key, val) => ipcRenderer.invoke('settings-set', key, val),
    clearHistory: () => ipcRenderer.invoke('settings-clear-history'),
    clearBrowsingData: (opts) => ipcRenderer.invoke('clear-browsing-data', opts),
    privacyStats: () => ipcRenderer.invoke('privacy-get-stats'),
    toggleBookmarkBar: () => ipcRenderer.send('toggle-bookmark-bar'),
    openHistoryTab: () => ipcRenderer.invoke('open-history-tab'),
    openBookmarksTab: () => ipcRenderer.invoke('open-bookmarks-tab'),
    cachedFavicon: (host) => ipcRenderer.invoke('favicon-cached', host),
    shortcutSheet: () => ipcRenderer.invoke('shortcuts-sheet'),
    shortcutRecording: (on) => ipcRenderer.invoke('shortcuts-recording', !!on),
});
expose('northstarSpellcheck', {
    state: () => ipcRenderer.invoke('spellcheck:state'),
    set: (patch) => ipcRenderer.invoke('spellcheck:set', patch),
    words: () => ipcRenderer.invoke('spellcheck:words'),
    addWord: (w) => ipcRenderer.invoke('spellcheck:add-word', w),
    removeWord: (w) => ipcRenderer.invoke('spellcheck:remove-word', w),
});
expose('northstarProfiles', {
    current: () => ipcRenderer.invoke('profiles:current'),
    update: (id, patch) => ipcRenderer.invoke('profiles:update', id, patch),
    onSpacesChanged: (cb) => ipcRenderer.on('profiles:changed', () => cb()),
});
// called containers in the code
expose('northstarLogins', {
    list: () => ipcRenderer.invoke('containers:profiles'),
    create: (name) => ipcRenderer.invoke('containers:createNamed', name),
    update: (id, patch) => ipcRenderer.invoke('containers:update', id, patch),
    remove: (id) => ipcRenderer.invoke('containers:remove', id),
    assign: (spaceId, id) => ipcRenderer.invoke('profiles:update', spaceId, { container: id }),
    onChanged: (cb) => ipcRenderer.on('login-profiles:changed', () => cb()),
});
expose('northstarAppearance', {
    get: () => ipcRenderer.invoke('appearance-get'),
    // v: hex color or a preset id, returns the accent for both modes
    accent: (v) => ipcRenderer.invoke('appearance-accent', v),
    onChanged: (fn) => ipcRenderer.on('appearance-changed', (_e, now) => fn(now)),
});
expose('northstarEngines', {
    list: () => ipcRenderer.invoke('engines:list'),
    save: (engine) => ipcRenderer.invoke('engines:save', engine),
    remove: (id) => ipcRenderer.invoke('engines:remove', id),
    onChanged: (cb) => ipcRenderer.on('engines-changed', (_e, list) => cb(list)),
});
expose('northstarI18n', {
    locales: () => ipcRenderer.invoke('i18n:locales'),
    set: (id) => ipcRenderer.invoke('i18n:set', id),
});
expose('northstarZoom', {
    list: () => ipcRenderer.invoke('zoom:list'),
    clear: (origin) => ipcRenderer.invoke('zoom:clear', origin),
});
expose('userData', {
    importBookmarks: () => ipcRenderer.invoke('data:import-bookmarks'),
    exportBookmarks: () => ipcRenderer.invoke('data:export-bookmarks'),
    importPasswords: () => ipcRenderer.invoke('data:import-passwords'),
    exportPasswords: () => ipcRenderer.invoke('data:export-passwords'),
    exportHistory: () => ipcRenderer.invoke('data:export-history'),
    reveal: (p) => ipcRenderer.invoke('data:reveal', p),
    clearCertExceptions: () => ipcRenderer.invoke('cert:clear-exceptions'),
    checkUpdate: (force) => ipcRenderer.invoke('app:check-update', force),
    updateState: () => ipcRenderer.invoke('app:update-state'),
    installUpdate: () => ipcRenderer.invoke('app:install-update'),
    onUpdateState: (cb) => ipcRenderer.on('update-state', (_e, s) => cb(s)),
    openRelease: (url) => ipcRenderer.invoke('app:open-release', url),
    openNotices: () => ipcRenderer.invoke('app:open-notices'),
    defaultBrowserStatus: () => ipcRenderer.invoke('app:default-browser-status'),
    makeDefaultBrowser: () => ipcRenderer.invoke('app:make-default-browser'),
    keyProtection: () => ipcRenderer.invoke('app:key-protection'),
    openLog: () => ipcRenderer.invoke('app:open-log'),
    logTail: () => ipcRenderer.invoke('app:log-tail'),
    versions: () => ipcRenderer.invoke('app:version'),
    gpuLaunchedWith: () => ipcRenderer.invoke('gpu:launched-with'),
    relaunch: () => ipcRenderer.invoke('app:relaunch'),
});
// never sends the paths on disk
expose('northstarImport', {
    sources: () => ipcRenderer.invoke('import-wizard:sources'),
    run: (id, types) => ipcRenderer.invoke('import-wizard:run', id, types),
});
expose('northstarPasswords', {
    list: () => ipcRenderer.invoke('passwords-list'),
    reveal: (id) => ipcRenderer.invoke('passwords-reveal', id),
    remove: (id) => ipcRenderer.invoke('passwords-delete', id),
    onChanged: (cb) => ipcRenderer.on('passwords-changed', () => cb()),
});
expose('northstarExtensions', {
    list: () => ipcRenderer.invoke('extensions-list'),
    add: (mode) => ipcRenderer.invoke('extensions-add', mode),
    installId: (idOrUrl) => ipcRenderer.invoke('extensions-install-id', idOrUrl),
    openStore: () => ipcRenderer.invoke('extensions-open-store'),
    remove: (id) => ipcRenderer.invoke('extensions-remove', id),
    setEnabled: (id, enabled) => ipcRenderer.invoke('extensions-set-enabled', id, enabled),
    openOptions: (id) => ipcRenderer.invoke('extensions-open-options', id),
    onChanged: (cb) => ipcRenderer.on('extensions-changed', () => cb()),
});
document.addEventListener('mousedown', (e) => {
    if (e.button !== 0)
        return;
    try {
        ipcRenderer.send('content-view-click');
    }
    catch { }
}, true);
