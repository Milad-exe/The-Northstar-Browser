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
    if (theme && theme !== 'default')
        document.documentElement.setAttribute('data-theme', theme);
    else
        document.documentElement.removeAttribute('data-theme');
});
// one page for three views, the hash says which
contextBridge.exposeInMainWorld('splitUI', {
    role: () => (location.hash || '').replace('#', '') || 'divider',
    // the pointer leaves this thin view right away, so main follows the drag
    resizeStart: () => ipcRenderer.send('split:resize-start'),
    resizeEnd: () => ipcRenderer.send('split:resize-end'),
    // dir: 'left', 'right', 'top' or 'bottom'
    move: (pane, dir) => ipcRenderer.send('split:move', pane, dir),
    onOrient: (fn) => ipcRenderer.on('split:orient', (_e, o) => fn(o)),
});
