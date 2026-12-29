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
ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default') {
        document.documentElement.setAttribute('data-theme', theme);
    }
    else {
        document.documentElement.removeAttribute('data-theme');
    }
});
contextBridge.exposeInMainWorld('extPanel', {
    list: () => ipcRenderer.invoke('extensions-list'),
    setEnabled: (id, enabled) => ipcRenderer.invoke('extensions-set-enabled', id, enabled),
    remove: (id) => ipcRenderer.invoke('extensions-remove', id),
    openOptions: (id) => ipcRenderer.invoke('extensions-open-options', id),
    openStore: () => ipcRenderer.invoke('extensions-open-store'),
    setPinned: (id, pinned) => ipcRenderer.invoke('extensions-set-pinned', id, pinned),
    activate: (id) => ipcRenderer.invoke('extensions-activate', id),
    close: () => ipcRenderer.invoke('extensions-panel-close'),
    onData: (callback) => ipcRenderer.on('extensions-data', (_e, items) => callback(items)),
    // there's no devtools window to host these, so they open in the side panel
    devtoolsPanels: () => ipcRenderer.invoke('devtools-panels-list'),
    openDevtoolsPanel: (panelId) => ipcRenderer.invoke('devtools-panel-open', panelId),
    // rows vary in height, so the page measures itself
    setHeight: (h) => ipcRenderer.invoke('extensions-panel-height', h),
});
// main hides the view once leave-done comes back
contextBridge.exposeInMainWorld('overlayAnim', {
    onEnter: (fn) => ipcRenderer.on('overlay:enter', () => fn()),
    onLeave: (fn) => ipcRenderer.on('overlay:leave', () => fn()),
    leaveDone: () => { try { ipcRenderer.send('overlay:leave-done'); } catch (e) { /* view is gone */ } },
});
