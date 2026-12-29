'use strict';
const { contextBridge, ipcRenderer } = require('electron');
// inlined since a sandboxed preload can only require electron
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch { }
// sync, so the first paint already has the right theme
// then follow theme-changed, that one carries the space's theme and not just the global setting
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
catch (e) { /* no settings yet, the default theme is fine */ }
ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default')
        document.documentElement.setAttribute('data-theme', theme);
    else
        document.documentElement.removeAttribute('data-theme');
});
contextBridge.exposeInMainWorld('permissionUI', {
    onData: (cb) => ipcRenderer.on('permission-data', (_e, data) => cb(data)),
    decide: (id, allowed, remember, dismissed) => ipcRenderer.invoke('permission-decide', { id, allowed, remember, dismissed }),
    resize: (height) => ipcRenderer.invoke('permission-ui-resize', height),
});
