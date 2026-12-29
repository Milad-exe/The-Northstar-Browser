'use strict';
// the library only learns about a window from its tabs, so with none getCurrent() is null
// and extensions crash on `.id`
// same shape and ids as the library's, the polyfill only uses this when the library has nothing
module.exports = ({ handle, focusedWindow, windowManager }) => {
    const windowDetails = (windowRecord) => {
        const win = windowRecord?.window;
        if (!win || win.isDestroyed())
            return null;
        const [left, top] = win.getPosition();
        const [width, height] = win.getSize();
        let state = 'normal';
        if (win.isMinimized()) state = 'minimized';
        else if (win.isMaximized()) state = 'maximized';
        else if (win.isFullScreen()) state = 'fullscreen';
        return {
            id: win.id,
            focused: win.isFocused(),
            top, left, width, height,
            incognito: !!windowRecord.private,
            type: 'normal',
            state,
            alwaysOnTop: win.isAlwaysOnTop(),
            tabs: [],
            sessionId: 'default',
        };
    };
    // extensions don't run in private windows, so leave those out
    const isPrivateWindow = (windowRecord) => !!(windowRecord?.private || windowRecord?.tabs?.isPrivateWindow);
    const allWindowDetails = () => {
        const out = [];
        for (const windowRecord of (windowManager.windows?.values?.() || [])) {
            if (isPrivateWindow(windowRecord))
                continue;
            const d = windowDetails(windowRecord);
            if (d) out.push(d);
        }
        return out;
    };
    handle('ext:windows.getAll', () => allWindowDetails());
    handle('ext:windows.getCurrent', () => {
        const windowRecord = focusedWindow();
        return (!isPrivateWindow(windowRecord) && windowDetails(windowRecord)) || allWindowDetails()[0] || null;
    });
};
