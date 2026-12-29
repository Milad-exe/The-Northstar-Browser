'use strict';
// "Use graphics acceleration when available"
// has to be applied before app ready, and the settings file may not be readable by then,
// so this one setting is also kept in a small plain file. needs a restart
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const log = require('./log');

const prefFile = () => path.join(app.getPath('userData'), 'northstar', 'gpu.json');
let launchedWith = true;

function read() {
    try {
        return JSON.parse(fs.readFileSync(prefFile(), 'utf-8')).hardwareAcceleration !== false;
    }
    catch (e) {
        if (e.code !== 'ENOENT')
            log.warn('gpu', 'could not read the graphics setting; keeping acceleration on', e);
        return true; // the default
    }
}

// call before 'ready'
function applyAtStartup() {
    launchedWith = read();
    if (!launchedWith) {
        app.disableHardwareAcceleration();
        log.info('gpu', 'graphics acceleration is off (Settings › Performance)');
    }
}

// for the next launch
function save(on) {
    try {
        fs.mkdirSync(path.dirname(prefFile()), { recursive: true });
        fs.writeFileSync(prefFile(), JSON.stringify({ hardwareAcceleration: !!on }));
    }
    catch (e) { log.warn('gpu', 'could not save the graphics setting', e); }
}

// in case the file was deleted
function sync(on) {
    if (read() !== !!on)
        save(on);
}

module.exports = { applyAtStartup, save, sync, launchedWith: () => launchedWith };
