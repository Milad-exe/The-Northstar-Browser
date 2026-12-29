'use strict';
/**
 * Wiring only: click-outside dismissal lives in features/popup-dismiss.js.
 *
 * ipc/index.js auto-loads this file, and its register() starts the watcher
 * with the WindowManager. The re-exports keep older `require('../ipc/popup-dismiss')`
 * callers working; new code requires features/popup-dismiss directly.
 */
const popupDismiss = require('../features/popup-dismiss');

function register(_ipcMain, { windowManager }) {
    popupDismiss.start(windowManager);
}

module.exports = {
    register,
    dismissAll: popupDismiss.dismissAll,
    arm: popupDismiss.arm,
    isAnyOpen: popupDismiss.isAnyOpen,
};
