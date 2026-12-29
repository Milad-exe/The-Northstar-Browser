const { contextBridge, ipcRenderer } = require('electron');
// inlined since a sandboxed preload can only require electron
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch { }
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
contextBridge.exposeInMainWorld('splitDrop', {
    drop: (zone) => ipcRenderer.send('split-drop:drop', zone || null),
    cancel: () => ipcRenderer.send('split-drop:drop', null),
    // a drag from another window never fires pointer events here, so main sends the zone
    onHint: (fn) => ipcRenderer.on('split-drop:hint', (_e, zone) => fn(zone)),
    // the view is reused between drags
    onReset: (fn) => ipcRenderer.on('split-drop:reset', () => fn()),
});
