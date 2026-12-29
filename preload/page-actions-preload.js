// sandboxed, so electron is the only thing it can require
const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default')
        document.documentElement.setAttribute('data-theme', theme);
    else
        document.documentElement.removeAttribute('data-theme');
});

contextBridge.exposeInMainWorld('overlayPageActions', {
    run: (action) => ipcRenderer.invoke('page-actions-run', action),
    close: () => ipcRenderer.invoke('page-actions-close'),
    onState: (fn) => ipcRenderer.on('page-actions-state', (_e, s) => fn(s)),
});
// main hides the view once leave-done comes back
contextBridge.exposeInMainWorld('overlayAnim', {
    onEnter: (fn) => ipcRenderer.on('overlay:enter', () => fn()),
    onLeave: (fn) => ipcRenderer.on('overlay:leave', () => fn()),
    leaveDone: () => { try { ipcRenderer.send('overlay:leave-done'); } catch (e) { /* view is gone */ } },
});
