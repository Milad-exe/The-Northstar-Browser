// saves straight to Downloads under a free name, no dialog
// the list is in memory only
'use strict';
const log = require('./log');
const fs = require('fs');
const path = require('path');
const { app, shell } = require('electron');
class DownloadManager {
    items; // plain records, safe to send over IPC
    handles; // id -> Electron DownloadItem
    listeners;
    nextId;
    constructor() {
        this.items = new Map();
        this.handles = new Map();
        this.listeners = new Set();
        this.nextId = 1;
        this._promptNext = false; // the next download gets a Save As dialog, then it resets
    }
    saveAs(webContents, url) {
        if (!webContents || webContents.isDestroyed() || !url) return;
        this._promptNext = true;
        try { webContents.downloadURL(url); }
        catch { this._promptNext = false; }
    }
    // saves the page as it is now with its images and styles, so it opens offline
    // a tab showing a PDF or image saves that file instead
    async savePage(window, webContents) {
        const url = webContents.getURL();
        if (!/^https?:/i.test(url))
            return;
        // too busy to answer, so treat it as a page
        const type = await Promise.race([
            webContents.mainFrame.executeJavaScript('document.contentType').catch((e) => { log.debug('download-manager', 'page type', e); return ''; }),
            new Promise((resolve) => setTimeout(resolve, 500, '')),
        ]);
        if (type && !/html|xml/i.test(type)) {
            this.saveAs(webContents, url);
            return;
        }
        try {
            const { canceled, filePath } = await require('electron').dialog.showSaveDialog(window, {
                title: 'Save page as',
                defaultPath: new URL(url).hostname.replace(/^www\./, '') + '.html',
                filters: [{ name: 'Web page, complete', extensions: ['html'] }],
            });
            if (!canceled && filePath && !webContents.isDestroyed())
                await webContents.savePage(filePath, 'HTMLComplete');
        }
        catch (e) { log.warn('download-manager', 'could not save the page', e); }
    }
    // fn(record), null = the list changed, fetch it again
    onChanged(fn) { this.listeners.add(fn); }
    _emit(record) {
        for (const fn of this.listeners) {
            try {
                fn(record ? { ...record } : null);
            }
            catch (e) { log.debug('download-manager', '_emit', e); }
        }
    }
    // once per session
    attach(session, { private: isPrivate = false } = {}) {
        session.on('will-download', (_event, item) => {
            const id = this.nextId++;
            const dir = app.getPath('downloads');
            const filename = item.getFilename() || 'download';
            const promptForPath = this._promptNext;
            this._promptNext = false;
            let savePath;
            if (promptForPath) {
                // we don't know the real path until the user picks one, it's updated on the first
                // event
                // opens in the last folder used this session
                item.setSaveDialogOptions({ title: 'Save As', defaultPath: path.join(this.lastSaveDir || dir, filename) });
                savePath = path.join(dir, filename); // placeholder until then
            }
            else {
                savePath = uniquePath(dir, filename);
                item.setSavePath(savePath);
            }
            const record = {
                id,
                filename: path.basename(savePath),
                savePath,
                url: item.getURL(),
                totalBytes: item.getTotalBytes(),
                receivedBytes: 0,
                state: 'progressing', // progressing | completed | cancelled | interrupted
                paused: false,
                private: isPrivate,
                startTime: Date.now(),
                // installers and scripts get a warning and need a second click
                dangerous: isDangerousFile(path.basename(savePath)),
            };
            // only listed once a place is picked, a cancelled dialog leaves nothing behind
            let listed = !promptForPath;
            const list = () => {
                if (listed)
                    return true;
                if (!item.getSavePath())
                    return false;
                listed = true;
                this.items.set(id, record);
                this.lastSaveDir = path.dirname(item.getSavePath());
                return true;
            };
            this.handles.set(id, item);
            if (listed) {
                this.items.set(id, record);
                this._emit(record);
            }
            const refreshPath = () => {
                const actual = item.getSavePath();
                if (actual && actual !== record.savePath) {
                    record.savePath = actual;
                    record.filename = path.basename(actual);
                    record.dangerous = isDangerousFile(record.filename);
                }
            };
            item.on('updated', (_e, state) => {
                if (!list())
                    return;
                refreshPath();
                record.receivedBytes = item.getReceivedBytes();
                record.totalBytes = item.getTotalBytes();
                record.paused = item.isPaused();
                record.state = state === 'interrupted' ? 'interrupted' : 'progressing';
                this._emit(record);
            });
            item.once('done', (_e, state) => {
                if (!list()) {
                    this.handles.delete(id); // dialog cancelled
                    return;
                }
                refreshPath();
                record.state = state; // completed | cancelled | interrupted
                record.receivedBytes = item.getReceivedBytes();
                record.paused = false;
                this.handles.delete(id);
                this._emit(record);
            });
        });
    }
    // newest first. normal windows never list private downloads
    getAll({ includePrivate = false } = {}) {
        return Array.from(this.items.values())
            .filter(r => includePrivate || !r.private)
            .sort((a, b) => b.startTime - a.startTime)
            .map(r => ({ ...r }));
    }
    // once nothing private is open
    forgetPrivate() {
        for (const [id, r] of [...this.items]) {
            if (!r.private)
                continue;
            this.items.delete(id);
            this.handles.delete(id);
        }
    }
    hasActive() {
        for (const r of this.items.values()) {
            if (r.state === 'progressing')
                return true;
        }
        return false;
    }
    cancel(id) { try {
        this.handles.get(id)?.cancel();
    }
    catch (e) { log.debug('download-manager', 'cancel', e); } }
    pause(id) { try {
        this.handles.get(id)?.pause();
    }
    catch (e) { log.debug('download-manager', 'pause', e); } }
    resume(id) { try {
        this.handles.get(id)?.resume();
    }
    catch (e) { log.debug('download-manager', 'resume', e); } }
    // dangerous files need confirmed = true, so one stray click can't run a drive-by download
    // returns whether it was opened
    openFile(id, confirmed = false) {
        const r = this.items.get(id);
        if (r?.state !== 'completed')
            return false;
        if (r.dangerous && !confirmed)
            return false;
        try {
            shell.openPath(r.savePath);
            return true;
        }
        catch (e) { log.debug('download-manager', 'openFile', e); return false; }
    }
    showInFolder(id) {
        const r = this.items.get(id);
        if (r) {
            try {
                shell.showItemInFolder(r.savePath);
            }
            catch (e) { log.debug('download-manager', 'showInFolder', e); }
        }
    }
    remove(id) {
        const r = this.items.get(id);
        if (!r || r.state === 'progressing')
            return;
        this.items.delete(id);
        this._emit(null);
    }
    clearFinished() {
        let changed = false;
        for (const [id, r] of this.items) {
            if (r.state !== 'progressing') {
                this.items.delete(id);
                changed = true;
            }
        }
        if (changed)
            this._emit(null);
    }
}
// things that run or install when opened
const DANGEROUS_EXT = new Set([
    'exe', 'msi', 'bat', 'cmd', 'com', 'ps1', 'scr', 'vbs', 'js', 'jar',
    'dmg', 'pkg', 'sh', 'appimage', 'deb', 'rpm',
]);
function isDangerousFile(name) {
    const ext = path.extname(String(name || '')).replace(/^\./, '').toLowerCase();
    return DANGEROUS_EXT.has(ext);
}
// "report.pdf" -> "report (1).pdf"
function uniquePath(dir, filename) {
    const ext = path.extname(filename);
    const base = path.basename(filename, ext);
    let candidate = path.join(dir, filename);
    for (let n = 1; n < 1000; n++) {
        try {
            if (!fs.existsSync(candidate))
                break;
        }
        catch {
            break;
        }
        candidate = path.join(dir, `${base} (${n})${ext}`);
    }
    return candidate;
}

const instance = new DownloadManager();
instance.isDangerousFile = isDangerousFile; // for the tests
module.exports = instance;