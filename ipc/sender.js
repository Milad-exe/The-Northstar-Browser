'use strict';
// finds the window a message came from
// forWindow(fn) calls fn(windowRecord, ...args) and does nothing if there's no window, use
// windowOf when you need the event
// no register() here, so ipc/index.js skips it
function senderLookup(windowManager) {
    const windowOf = (e) => windowManager.getWindowByWebContents(e.sender);
    const forWindow = (fn) => (e, ...args) => {
        const windowRecord = windowOf(e);
        return windowRecord ? fn(windowRecord, ...args) : undefined;
    };
    return { windowOf, forWindow };
}

module.exports = { senderLookup };
