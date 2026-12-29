const { app } = require('electron');
const path = require('path');
// works in dev and in the packaged asar, package.json is next to the files in both
function resolveAppFile(rel) {
    return path.join(app.getAppPath(), rel);
}

// only our own pages, any other file:// url is treated like a web page
let appRootUrl = null;
function isAppFileUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('file://'))
        return false;
    if (!appRootUrl)
        appRootUrl = decodeURI(require('url').pathToFileURL(app.getAppPath()).href.replace(/\/?$/, '/')).toLowerCase();
    try { return decodeURI(url).toLowerCase().startsWith(appRootUrl); }
    catch { return url.toLowerCase().startsWith(appRootUrl); } // malformed % escape
}

module.exports = { resolveAppFile, isAppFileUrl };
