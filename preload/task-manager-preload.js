const { contextBridge, ipcRenderer } = require('electron');
// SANDBOXED, like every overlay preload: electron IPC only, no shared modules.
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch { }
// The theme id, so the page matches the app the instant it shows; the
// colours themselves arrive as injected CSS (features/theme-runtime.js).
try {
    const settings = ipcRenderer.sendSync('settings-get-sync');
    if (settings && settings.theme && settings.theme !== 'default') {
        const applyTheme = () => document.documentElement.setAttribute('data-theme', settings.theme);
        if (document.documentElement) applyTheme();
        else document.addEventListener('DOMContentLoaded', applyTheme);
    }
}
catch { }
ipcRenderer.on('theme-changed', (_e, theme) => {
    if (theme && theme !== 'default') document.documentElement.setAttribute('data-theme', theme);
    else document.documentElement.removeAttribute('data-theme');
});
contextBridge.exposeInMainWorld('taskManager', {
    snapshot: () => ipcRenderer.invoke('task-manager:snapshot'),
    end: (pid) => ipcRenderer.invoke('task-manager:end', pid),
});
