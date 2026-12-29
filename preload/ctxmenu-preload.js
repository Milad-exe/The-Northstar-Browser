const { contextBridge, ipcRenderer } = require('electron');
// inlined since a sandboxed preload can only require electron
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch { }
// sync, so the first paint already has the right theme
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

// picks go back as row indices (or { emoji }), the actual handlers live in the chrome
contextBridge.exposeInMainWorld('overlayMenu', {
    onOpen: (cb) => ipcRenderer.on('ctxmenu:data', (_e, data) => cb(data)),
    // covers the first open, where the push can arrive before the listener exists
    ready: () => ipcRenderer.invoke('ctxmenu:ready'),
    pick: (result) => ipcRenderer.send('ctxmenu:pick', result),
    dismiss: () => ipcRenderer.send('ctxmenu:dismiss'),
    // each submenu level is its own view, `level` says which
    sub: (data) => ipcRenderer.send('ctxmenu:sub', data),
    subClose: (level) => ipcRenderer.send('ctxmenu:sub-close', level),
    relay: (level, msg) => ipcRenderer.send('ctxmenu:relay', level, msg),
    onRelay: (cb) => ipcRenderer.on('ctxmenu:relay', (_e, msg) => cb(msg)),
    // the card's position in window coordinates, main crops the view to it
    fit: (box) => ipcRenderer.send('ctxmenu:sub-fit', box),
});
