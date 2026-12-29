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
contextBridge.exposeInMainWorld('findAPI', {
    search: (searchTerm) => ipcRenderer.invoke('find-search', searchTerm),
    findNext: () => ipcRenderer.invoke('find-next'),
    findPrevious: () => ipcRenderer.invoke('find-previous'),
    clearSearch: () => ipcRenderer.invoke('find-clear'),
    close: () => ipcRenderer.invoke('find-close'),
    // the last search, shown selected so typing replaces it
    onPrefill: (callback) => {
        ipcRenderer.on('find-prefill', (_e, term) => callback(String(term || '')));
    },
    onMatchesUpdated: (callback) => {
        ipcRenderer.on('find-matches-updated', (_e, current, total) => {
            callback(current, total);
        });
    }
});
