// sandboxed, so electron is the only thing it can require
// that's why this isn't shared with settings-preload.js
const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default')
        document.documentElement.setAttribute('data-theme', theme);
    else
        document.documentElement.removeAttribute('data-theme');
});

contextBridge.exposeInMainWorld('northstarAppearance', {
    get: () => ipcRenderer.invoke('appearance-get'),
    // v: hex color or a preset id, returns the accent for both modes
    accent: (v) => ipcRenderer.invoke('appearance-accent', v),
    onChanged: (fn) => ipcRenderer.on('appearance-changed', (_e, now) => fn(now)),
});

contextBridge.exposeInMainWorld('northstarSettings', {
    set: (key, val) => ipcRenderer.invoke('settings-set', key, val),
    get: () => ipcRenderer.invoke('settings-get'),
});

contextBridge.exposeInMainWorld('overlayThemePanel', {
    close: () => ipcRenderer.invoke('theme-panel-close'),
    // scope: space id, or null for the global theme
    context: () => ipcRenderer.invoke('theme-panel-context'),
    onScope: (fn) => ipcRenderer.on('theme-panel-scope', (_e, scope) => fn(scope)),
    resize: (h) => ipcRenderer.invoke('theme-panel-resize', h),
});

contextBridge.exposeInMainWorld('northstarProfiles', {
    list: () => ipcRenderer.invoke('profiles:list'),
    update: (id, patch) => ipcRenderer.invoke('profiles:update', id, patch),
});
// main hides the view once leave-done comes back
contextBridge.exposeInMainWorld('overlayAnim', {
    onEnter: (fn) => ipcRenderer.on('overlay:enter', () => fn()),
    onLeave: (fn) => ipcRenderer.on('overlay:leave', () => fn()),
    leaveDone: () => { try { ipcRenderer.send('overlay:leave-done'); } catch (e) { /* view is gone */ } },
});
