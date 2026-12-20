const { app } = require('electron');
const path = require('path');
/**
 * Resolve an app-root-relative path like 'renderer/Browser/index.html' to an
 * absolute path. app.getAppPath() points at the directory holding package.json
 * in both dev (project root) and packaged (asar root), and the app's files live
 * directly under it, so this just anchors the relative path there.
 */
function resolveAppFile(rel) {
    return path.join(app.getAppPath(), rel);
}

/**
 * Is this URL one of Northstar's OWN pages (a file:// URL inside the app)? Any
 * other file:// URL is the user's file and is a page like a web page: its path
 * in the bar, its title on the tab, a step in history, no theme injected.
 */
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
