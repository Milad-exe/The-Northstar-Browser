'use strict';
// where windows are on the screen, and remembering it
// mixed into WindowManager, `this` is the WindowManager instance
const { BrowserWindow, screen } = require('electron');
const log = require('../log');

module.exports = {
    // saved bounds, or next to the last window. null = no idea
    _boundsForNewWindow(savedState) {
        const savedBounds = this.windows.size === 0
            ? (savedState?.normalBounds || savedState?.bounds || this.persistence.get('windowBounds'))
            : null;
        let restoredBounds = (savedBounds && savedBounds.width > 0 && savedBounds.height > 0)
            ? this._clampBoundsToDisplays(savedBounds)
            : null;
        // copy the size of the open window and shift it a bit
        if (!restoredBounds && this.windows.size > 0) {
            try {
                const focused = BrowserWindow.getFocusedWindow();
                const sourceRecord = (focused && this.getWindowByWebContents(focused.webContents))
                    || this.windows.get(this.lastFocusedWindowId);
                const src = sourceRecord?.window;
                if (src && !src.isDestroyed()) {
                    const nb = src.getNormalBounds();
                    const wa = screen.getDisplayMatching(nb).workArea;
                    const width = Math.min(nb.width, wa.width), height = Math.min(nb.height, wa.height);
                    let x = nb.x + 24, y = nb.y + 24;
                    // off screen, so start again in the corner
                    if (x + width > wa.x + wa.width || y + height > wa.y + wa.height) {
                        x = wa.x;
                        y = wa.y;
                    }
                    restoredBounds = { x, y, width, height };
                }
            }
            catch (e) { log.debug('window-manager', 'size from current window', e); }
        }
        return restoredBounds;
    },
    _clampBoundsToDisplays(bounds) {
        try {
            const displays = screen.getAllDisplays();
            const { x, y, width, height } = bounds;
            const visible = displays.some(d => {
                const wa = d.workArea;
                return x < wa.x + wa.width - 50 &&
                    x + width > wa.x + 50 &&
                    y < wa.y + wa.height - 50 &&
                    y + height > wa.y + 50;
            });
            if (!visible) {
                const primary = screen.getPrimaryDisplay().workArea;
                return { x: primary.x, y: primary.y, width, height };
            }
        }
        catch (e) { log.debug('window-manager', '_clampBoundsToDisplays', e); }
        return bounds;
    },
    _persistWindowBounds(window, options = {}) {
        try {
            if (!window || window.isDestroyed())
                return;
            const { forceNormal = false } = options || {};
            const isMinimized = typeof window.isMinimized === 'function' ? window.isMinimized() : false;
            const isMaximized = forceNormal ? false
                : (typeof window.isMaximized === 'function' ? window.isMaximized() : false);
            const windowRecord = this.getWindowByWebContents?.(window.webContents);
            const isHtmlFullScreen = !!windowRecord?.tabs?.isHtmlFullScreen;
            const isFullScreen = forceNormal ? false
                : (!isHtmlFullScreen && (typeof window.isFullScreen === 'function' ? window.isFullScreen() : false));
            const bounds = window.getBounds();
            const normalBounds = (isMinimized || isMaximized || isFullScreen) && typeof window.getNormalBounds === 'function'
                ? window.getNormalBounds()
                : bounds;
            if (normalBounds && normalBounds.width > 0 && normalBounds.height > 0) {
                this.persistence.set('windowBounds', normalBounds);
                this.persistence.set('windowState', {
                    bounds,
                    normalBounds,
                    isMaximized,
                    isFullScreen,
                });
            }
        }
        catch (e) { log.debug('window-manager', 'normalBounds', e); }
    },
    _persistPrimaryWindowBounds() {
        try {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused && !focused.isDestroyed()) {
                this._persistWindowBounds(focused);
                return;
            }
            const primary = this.getPrimaryWindow();
            if (primary?.window)
                this._persistWindowBounds(primary.window);
        }
        catch (e) { log.debug('window-manager', '_persistPrimaryWindowBounds', e); }
    },
    _saveBoundsWhenMoved(window) {
        let _saveBoundsTimer = null;
        const _saveBounds = () => {
            clearTimeout(_saveBoundsTimer);
            _saveBoundsTimer = setTimeout(() => {
                if (!window || window.isDestroyed())
                    return;
                // maximize, full screen and minimize fire resize too
                // saving then would overwrite isMaximized with false
                const maxed = typeof window.isMaximized === 'function' && window.isMaximized();
                const full = typeof window.isFullScreen === 'function' && window.isFullScreen();
                const mini = typeof window.isMinimized === 'function' && window.isMinimized();
                if (maxed || full || mini)
                    return;
                this._persistWindowBounds(window, { forceNormal: true });
            }, 400);
        };
        window.on('resize', _saveBounds);
        window.on('move', _saveBounds);
    },
};
