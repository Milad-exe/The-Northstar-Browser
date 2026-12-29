'use strict';
/**
 * One way to build an overlay view.
 *
 * Every menu, panel and prompt is its own WebContentsView over the page, and
 * each was built by the same hand-written sequence: a view with its sandboxed
 * preload, a transparent background (the card inside draws its own), the
 * panel radius, hidden until placed, added to the window, then its page
 * loaded. This is that sequence, once, in the order the copies used.
 *
 * Building the view is all this does. The caller still stores it on the
 * window record under a field listed in features/overlay-registry.js
 * (CLAUDE.md invariant 4); otherwise it sinks behind the page and cannot
 * resolve its window. A panel you press away is features/panel.js, which
 * builds on this.
 */
const path = require('path');
const { WebContentsView } = require('electron');
const { resolveAppFile } = require('../app-paths');
const log = require('./log');

const TRANSPARENT = '#00000000';
const PRELOAD_DIR = path.join(__dirname, '../preload');

/**
 * @param {Electron.BrowserWindow} win  the window the view is added to
 * @param {object} opts
 * @param {string} opts.preload         file name in preload/, e.g. 'menu-preload.js'
 * @param {string} [opts.page]          app-relative page to load, e.g.
 *                                      'renderer/Menu/index.html'; omit to load it yourself
 * @param {object} [opts.loadOptions]   passed to loadFile (e.g. { hash })
 * @param {number} [opts.radius]        view corner radius; omit for a square view
 * @param {boolean} [opts.shadow]       the page draws its card's shadow inside the
 *                                      view (html.casts-shadow): place it with
 *                                      overlay-bounds withShadow(); never rounded
 * @param {boolean} [opts.hidden]       start invisible (shown once placed)
 * @param {Electron.Rectangle} [opts.bounds]  set before the view is added
 * @param {object} [opts.webPreferences]      extra preferences (sandbox, transparent, …)
 * @param {string} [opts.logTag]        log area for a failure inside
 * @returns {Electron.WebContentsView}
 */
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

/**
 * Take an overlay view out of its window AND end its renderer. Removing a
 * WebContentsView does not destroy its webContents — the renderer process lives
 * on, unreachable, so a view built per open leaked a process every time.
 */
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
