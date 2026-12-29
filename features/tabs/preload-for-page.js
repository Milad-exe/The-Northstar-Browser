// Settings gets a privileged preload (passwords, extensions), everything else the normal one
// only by its page type or its real file path. never match on the url,
// https://evil.com/Settings/ would get it too
'use strict';
const path = require('path');

const base = path.join(__dirname, '../../preload');
const settingsDir = path.normalize(path.join(__dirname, '../../renderer/Settings'));

function isInternalSettingsFile(kind) {
    if (typeof kind !== 'string')
        return false;
    let filePath = null;
    if (kind.startsWith('file:')) {
        try { filePath = decodeURIComponent(new URL(kind).pathname); }
        catch { return false; }
    }
    else if (path.isAbsolute(kind)) {
        filePath = kind;
    }
    else {
        return false;
    }
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(filePath))
        filePath = filePath.slice(1);
    const rel = path.relative(settingsDir, path.normalize(filePath));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

module.exports = function preloadForPage(kind) {
    // 'settings' is the page type, the other check is for its file
    if (kind === 'settings' || isInternalSettingsFile(kind))
        return path.join(base, 'settings-preload.js');
    return path.join(base, 'preload.js');
};
