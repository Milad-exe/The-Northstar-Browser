// same icon in every theme, it's how you spot the app in the taskbar
// drawn in renderer/assets/logo.svg, the png/ico/icns files are rendered from it
const { app, nativeImage } = require('electron');
const { resolveAppFile } = require('../app-paths');
const log = require('./log');

// the logo's two colours, nothing draws the icon from these
const FIELD = '#0e0e10';
const MARK = '#f4f3ef';

let cached = null;

// logo-win.png is padded for the taskbar's square slot
// window-manager uses the same file per platform, change both
const ICON_FILE = process.platform === 'win32' ? 'logo-win.png' : 'logo.png';

function icon() {
    if (cached === null) {
        const img = nativeImage.createFromPath(resolveAppFile(ICON_FILE));
        cached = img.isEmpty() ? false : img;
    }
    return cached || null;
}

function setEverywhere(img, windowManager) {
    if (!img)
        return;
    try {
        if (process.platform === 'darwin') {
            app.dock?.setIcon(img);
            return;
        }
        windowManager?.getAllWindows?.().forEach(windowRecord => {
            try { windowRecord.window.setIcon(img); }
            catch (e) { log.debug('app-icon', 'setIcon', e); }
        });
    }
    catch (e) {
        log.warn('app-icon', 'apply', e);
    }
}

// `_theme` is ignored, callers still pass it
function apply(_theme, windowManager) {
    const img = icon();
    if (!img) {
        log.warn('app-icon', `${ICON_FILE} missing or unreadable`);
        return false;
    }
    setEverywhere(img, windowManager);
    return true;
}

// new windows start with the bundle icon
function applyToWindow(win) {
    if (process.platform === 'darwin')
        return;
    const img = icon();
    if (!img)
        return;
    try { win.setIcon(img); }
    catch (e) { log.debug('app-icon', 'applyToWindow', e); }
}

module.exports = { apply, applyToWindow, icon, FIELD, MARK };
