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
contextBridge.exposeInMainWorld('pwPrompt', {
    onData: (cb) => ipcRenderer.on('password-prompt-data', (_e, d) => cb(d)),
    save: () => ipcRenderer.invoke('passwords-save-confirmed'),
    never: () => ipcRenderer.invoke('passwords-never'),
    close: () => ipcRenderer.invoke('passwords-prompt-close'),
});
