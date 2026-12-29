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
contextBridge.exposeInMainWorld('overlayDownloads', {
    getAll: () => ipcRenderer.invoke('downloads-get'),
    dragOut: (id) => ipcRenderer.send('downloads-drag-out', id),
    action: (name, id, confirmed) => ipcRenderer.invoke('downloads-action', name, id, confirmed),
    close: () => ipcRenderer.invoke('downloads-panel-close'),
    onData: (callback) => ipcRenderer.on('downloads-data', (_e, items) => callback(items)),
});
// the chrome can't see the pointer over this view, and the auto-close timer has to pause while it's
// here
const reportHover = (hovered) => { try { ipcRenderer.send('downloads-panel-hover-report', hovered); } catch { } };
window.addEventListener('mouseover', () => reportHover(true), { passive: true });
window.addEventListener('mouseout', (e) => { if (!e.relatedTarget) reportHover(false); }, { passive: true });
// main hides the view once leave-done comes back
contextBridge.exposeInMainWorld('overlayAnim', {
    onEnter: (fn) => ipcRenderer.on('overlay:enter', () => fn()),
    onLeave: (fn) => ipcRenderer.on('overlay:leave', () => fn()),
    leaveDone: () => { try { ipcRenderer.send('overlay:leave-done'); } catch (e) { /* view is gone */ } },
});
