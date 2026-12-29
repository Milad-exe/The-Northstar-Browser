// the panel itself is in features/mini-player.js
const miniPlayer = require('../features/mini-player');
function register(ipcMain, { windowManager }) {
    ipcMain.handle('mp-action', (e, act, value) => {
        miniPlayer.action(windowManager.getWindowByWebContents(e.sender), String(act || ''), value);
        return true;
    });
}

module.exports = { register };