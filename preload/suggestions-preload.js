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
// Preload for the Suggestions Overlay WebContentsView
contextBridge.exposeInMainWorld('overlaySuggestions', {
    onData: (callback) => ipcRenderer.on('suggestions-data', (_e, payload) => callback(payload)),
    cachedFavicon: (host) => ipcRenderer.invoke('favicon-cached', host),
    close: () => ipcRenderer.invoke('suggestions-close'),
    select: (item) => ipcRenderer.invoke('suggestions-select', item),
    pointerDown: () => ipcRenderer.invoke('suggestions-pointer-down'),
    // Pointer moved onto a row — keep the chrome's keyboard selection in sync.
    hover: (index) => ipcRenderer.invoke('suggestions-hover', index)
});
