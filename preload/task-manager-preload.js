const { contextBridge, ipcRenderer } = require('electron');
// inlined since a sandboxed preload can only require electron
try {
    contextBridge.exposeInMainWorld('northstarI18n', {
        getSync: () => { try { return ipcRenderer.sendSync('i18n-sync') || {}; } catch { return {}; } },
    });
}
catch { }
// just the theme id, the colors come in as injected CSS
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
