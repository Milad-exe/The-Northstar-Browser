'use strict';
// loads every ipc/*.js that exports register(), so a new file needs no wiring
// order doesn't matter, register() only adds handlers
const fs = require('fs');
const path = require('path');
const log = require('../features/log');

function registerAll(ipcMain, deps) {
    const names = [];
    for (const file of fs.readdirSync(__dirname)) {
        if (file === 'index.js' || !file.endsWith('.js'))
            continue;
        try {
            const mod = require(path.join(__dirname, file));
            if (typeof mod.register === 'function') {
                mod.register(ipcMain, deps);
                names.push(file.replace(/\.js$/, ''));
            }
        }
        catch (e) {
            log.error('ipc', `could not register ipc/${file}`, e);
        }
    }
    log.debug('ipc', `registered ${names.length} ipc modules: ${names.sort().join(', ')}`);
    return names;
}

module.exports = { registerAll };
