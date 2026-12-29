'use strict';
// is the page's frame there right now? send(), executeJavaScript() and insertCSS() throw
// while it's being swapped, and Electron logs that even if you catch it
// isDestroyed() isn't enough, the webContents outlives the frame
// a disposed frame throws on any access, a live one has a numeric routingId
function isFrameAlive(wc) {
    try {
        if (!wc || wc.isDestroyed() || wc.isCrashed())
            return false;
        const f = wc.mainFrame;
        return !!f && typeof f.routingId === 'number';
    }
    catch (e) {
        return false;
    }
}

module.exports = { isFrameAlive };
