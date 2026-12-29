// same icon in every theme, it's how you spot the app in the taskbar
// drawn in renderer/assets/logo.svg, the png/ico/icns files are rendered from it
const { app, nativeImage } = require('electron');
const { resolveAppFile } = require('../app-paths');
const log = require('./log');

let cached = null;

// logo-win.png is padded for the taskbar's square slot
// windows/new-window.js uses the same file per platform, change both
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

function apply(windowManager) {
    const img = icon();
    if (!img) {
        log.warn('app-icon', `${ICON_FILE} missing or unreadable`);
        return false;
    }
    setEverywhere(img, windowManager);
    return true;
}

module.exports = { apply, icon };
