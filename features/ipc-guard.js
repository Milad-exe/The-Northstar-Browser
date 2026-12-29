'use strict';
// only our own pages may call the privileged IPC handlers (passwords, settings, export etc.)
// ours = a file:// url inside the app folder. a html file opened from disk is file:// too,
// but not in there
const path = require('path');
let cachedRoot = null;

function appRoot() {
    if (cachedRoot)
        return cachedRoot;
    try {
        const { app } = require('electron');
        // so a symlinked checkout works too
        cachedRoot = path.normalize(app.getAppPath());
    }
    catch {
        cachedRoot = null;
    }
    return cachedRoot;
}

function isTrustedInternalUrl(url) {
    if (!url || typeof url !== 'string')
        return false;
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return false;
    }
    if (parsed.protocol !== 'file:')
        return false;
    const root = appRoot();
    if (!root)
        return false;
    let filePath;
    try {
        filePath = decodeURIComponent(parsed.pathname);
    }
    catch {
        return false;
    }
    // "/C:/..." -> "C:/...". has to be before normalize, that turns the first / into \ and this
    // stops matching, which blocked every page on Windows
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(filePath))
        filePath = filePath.slice(1);
    filePath = path.normalize(filePath);
    const rel = path.relative(root, filePath);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isTrustedInternalSender(sender) {
    try {
        return isTrustedInternalUrl(sender?.getURL?.());
    }
    catch {
        return false;
    }
}

module.exports = { isTrustedInternalUrl, isTrustedInternalSender };
