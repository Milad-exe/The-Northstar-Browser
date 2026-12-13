const { contextBridge, ipcRenderer } = require('electron');
// The catalogue, so this panel's labels follow the language setting. Inlined
// rather than required from a shared module: overlay preloads are SANDBOXED
// (only the chrome window sets sandbox:false), and a sandboxed preload can
// require 'electron' and nothing else.
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch { }
/* The theme, same bootstrap every other overlay preload carries — this one had
   none, so the context menu came up in the stock palette while the chrome
   around it wore the space's theme. Read synchronously at construction so the
   first paint is already right, then followed on every change. */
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
catch (e) { /* no settings yet: the default palette is the right fallback */ }
ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default')
        document.documentElement.setAttribute('data-theme', theme);
    else
        document.documentElement.removeAttribute('data-theme');
});

// Bridge for the context-menu overlay view. A pick is reported as either a path
// of row indices (regular menus) or { emoji } (the picker) — main forwards it to
// the chrome, which owns the actual handlers.
contextBridge.exposeInMainWorld('overlayMenu', {
    onOpen: (cb) => ipcRenderer.on('ctxmenu:data', (_e, data) => cb(data)),
    // What should be showing right now — for the first open of a session, where
    // the push can beat the listener.
    ready: () => ipcRenderer.invoke('ctxmenu:ready'),
    pick: (result) => ipcRenderer.send('ctxmenu:pick', result),
    dismiss: () => ipcRenderer.send('ctxmenu:dismiss'),
    // Submenus: each level is a window of its own (overlays.rs SUBMENUS).
    // Open level `level` beside a row, close it (and deeper), and pass a
    // message to another level of the same menu.
    sub: (data) => ipcRenderer.send('ctxmenu:sub', data),
    subClose: (level) => ipcRenderer.send('ctxmenu:sub-close', level),
    relay: (level, msg) => ipcRenderer.send('ctxmenu:relay', level, msg),
    onRelay: (cb) => ipcRenderer.on('ctxmenu:relay', (_e, msg) => cb(msg)),
    // A submenu's card box once placed ({ seq, x, y, w, h }, window
    // coordinates): main cuts that level's view to it and shows it.
    fit: (box) => ipcRenderer.send('ctxmenu:sub-fit', box),
});
