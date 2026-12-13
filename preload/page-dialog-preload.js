const { contextBridge, ipcRenderer } = require('electron');
// SANDBOXED, like every overlay preload: electron IPC only, no shared modules
// (CLAUDE.md invariant 13). The page dialog card (renderer/PageDialog/,
// features/page-dialogs.js).
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch (e) { console.error(e); }
try {
    const settings = ipcRenderer.sendSync('settings-get-sync');
    if (settings && settings.theme && settings.theme !== 'default') {
        const applyTheme = () => document.documentElement.setAttribute('data-theme', settings.theme);
        if (document.documentElement) applyTheme();
        else document.addEventListener('DOMContentLoaded', applyTheme);
    }
}
catch (e) { console.error(e); }
ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default') document.documentElement.setAttribute('data-theme', theme);
    else document.documentElement.removeAttribute('data-theme');
});
contextBridge.exposeInMainWorld('jsDialog', {
    onData: (fn) => ipcRenderer.on('dialog:data', (_e, d) => fn(d)),
    // A sign-in answers with its username as `text` and its password.
    answer: (ok, text, password) => ipcRenderer.send('dialog:answer', !!ok, text == null ? null : String(text), password == null ? null : String(password)),
    // The card's height, so the view is no taller than the card.
    size: (h) => ipcRenderer.send('dialog:size', Number(h) || 0),
});
contextBridge.exposeInMainWorld('overlayAnim', {
    onEnter: (fn) => ipcRenderer.on('overlay:enter', () => fn()),
    onLeave: (fn) => ipcRenderer.on('overlay:leave', () => fn()),
    leaveDone: () => { try { ipcRenderer.send('overlay:leave-done'); } catch (e) { /* gone */ } },
});
