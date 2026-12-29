const { app } = require('electron');
const path = require('path');
// the app's files sit next to package.json in dev and in the packaged asar, so
// getAppPath() works for both
function resolveAppFile(rel) {
    return path.join(app.getAppPath(), rel);
}

// true for our own pages, any other file:// url is the user's file and gets treated like a web page
let appRootUrl = null;
function isAppFileUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('file://'))
        return false;
    if (!appRootUrl)
        appRootUrl = decodeURI(require('url').pathToFileURL(app.getAppPath()).href.replace(/\/?$/, '/')).toLowerCase();
    try { return decodeURI(url).toLowerCase().startsWith(appRootUrl); }
    catch { return url.toLowerCase().startsWith(appRootUrl); } // malformed %-escape
}

module.exports = { resolveAppFile, isAppFileUrl };
