'use strict';
const { contextBridge, ipcRenderer } = require('electron');
// inlined since a sandboxed preload can only require electron
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch { }
try {
    const s = ipcRenderer.sendSync('settings-get-sync');
    const theme = (s && s.theme) || 'default';
    const apply = () => document.documentElement.setAttribute('data-theme', theme);
    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', apply);
    else
        apply();
}
catch { }
contextBridge.exposeInMainWorld('miniPlayerApi', {
    action: (act, value) => ipcRenderer.invoke('mp-action', act, value),
    onState: (fn) => ipcRenderer.on('mp-state', (_e, s) => fn(s)),
});
