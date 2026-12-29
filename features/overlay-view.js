'use strict';
// makes the view for a menu, panel or prompt
// store it in a field listed in overlay-registry.js, or it ends up behind the page
const path = require('path');
const { WebContentsView } = require('electron');
const { resolveAppFile } = require('../app-paths');
const log = require('./log');

const TRANSPARENT = '#00000000';
const PRELOAD_DIR = path.join(__dirname, '../preload');

// preload: file name in preload/
// page: path from the app root, leave it out to load it yourself
// loadOptions: passed to loadFile
// radius: leave it out for square corners
// shadow: the page draws its own shadow, place it with withShadow()
// hidden: show it once it's placed
// logTag: name in the log
function createOverlayView(win, {
    preload, page, loadOptions, radius, shadow = false, hidden = false, bounds, webPreferences, logTag = 'overlay-view',
}) {
    const view = new WebContentsView({
        webPreferences: {
            preload: path.join(PRELOAD_DIR, preload),
            contextIsolation: true,
            nodeIntegration: false,
            ...webPreferences,
        },
    });
    view.setBackgroundColor(TRANSPARENT);
    view.castsShadow = shadow;
    if (radius != null && !shadow) {
        try { view.setBorderRadius(radius); }
        catch (e) { log.debug(logTag, 'setBorderRadius', e); }
    }
    if (hidden)
        view.setVisible(false);
    if (bounds)
        view.setBounds(bounds);
    win.contentView.addChildView(view);
    if (page)
        view.webContents.loadFile(resolveAppFile(page), loadOptions);
    return view;
}

// removing a view doesn't end its renderer, so that leaked a process each time
function destroyOverlayView(win, view, where) {
    if (!view)
        return;
    try { win.contentView.removeChildView(view); }
    catch (e) { log.debug('overlay-view', `${where} remove`, e); }
    try {
        if (!view.webContents.isDestroyed())
            view.webContents.close();
    }
    catch (e) { log.debug('overlay-view', `${where} close`, e); }
}

module.exports = { createOverlayView, destroyOverlayView };
