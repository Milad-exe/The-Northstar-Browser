'use strict';
/**
 * IPC for the task manager window (features/task-manager.js). Both channels
 * answer only the task manager's own page.
 */
const taskManager = require('../features/task-manager');

function register(ipcMain, { windowManager }) {
    taskManager.bind(windowManager);
    ipcMain.handle('task-manager:snapshot', (e) => (taskManager.isTaskManager(e.sender) ? taskManager.snapshot() : []));
    ipcMain.handle('task-manager:end', (e, pid) => (taskManager.isTaskManager(e.sender) ? taskManager.endProcess(pid) : false));
}

module.exports = { register };
