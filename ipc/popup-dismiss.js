'use strict';
// ipc/index.js loads this and register() starts the watcher
// the re-exports are for older require('../ipc/popup-dismiss') callers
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
