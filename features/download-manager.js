/**
 * Download manager — standard behavior.
 *
 * Files save straight into the OS Downloads folder with a collision-free name
 * (no save dialog), progress is tracked per item, and the UI (toolbar button +
 * panel overlay, see ipc/downloads.js) is fed through the onChanged callback.
 *
 * Items live in memory for the session; attach() is called once per session
 * (default + private) from main.js.
 */
'use strict';
const log = require('./log');
const fs = require('fs');
const path = require('path');
const { app, shell } = require('electron');
class DownloadManager {
    items; // id → plain record (safe to send over IPC)
    handles; // id → live Electron DownloadItem
    listeners; // subscribers to download-list changes
    nextId;
    constructor() {
        this.items = new Map(); // id → plain record (safe to send over IPC)
        this.handles = new Map(); // id → live Electron DownloadItem
        this.listeners = new Set();
        this.nextId = 1;
        this._promptNext = false; // one-shot: next download shows a Save-As dialog
    }
    /**
     * Download a URL and let the user choose where to save it via the native
     * "Save As" dialog, instead of the silent auto-save to Downloads. Used by
     * the "Save … As…" context-menu items.
     */
    saveAs(webContents, url) {
        if (!webContents || webContents.isDestroyed() || !url) return;
        this._promptNext = true;
        try { webContents.downloadURL(url); }
        catch { this._promptNext = false; }
    }
    /**
     * "Save page as…": the page as it is now, with the pictures and styles it
     * needs, so it opens offline. A tab showing a file (a PDF, an image) saves
     * that file instead.
     */
    async savePage(window, webContents) {
        const url = webContents.getURL();
        if (!/^https?:/i.test(url))
            return;
        // A page too busy to answer is a page, not a file.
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
    /** Subscribe to item changes. fn(record|null) — null means "list changed, refetch". */
    onChanged(fn) { this.listeners.add(fn); }
    _emit(record) {
        for (const fn of this.listeners) {
            try {
                fn(record ? { ...record } : null);
            }
            catch (e) { log.debug('download-manager', '_emit', e); }
        }
    }
    /** Hook a session's downloads. Call once per session. */
    attach(session, { private: isPrivate = false } = {}) {
        session.on('will-download', (_event, item) => {
            const id = this.nextId++;
            const dir = app.getPath('downloads');
            const filename = item.getFilename() || 'download';
            const promptForPath = this._promptNext;
            this._promptNext = false;
            let savePath;
            if (promptForPath) {
                // "Save As…" — show the native save dialog. The real path isn't
                // known until the user confirms, so we refresh it from
                // item.getSavePath() on the first update / done event below.
                // Titled like every Save As dialog (it took the URL as its title).
                // It opens where the last Save As saved (this session), as Chrome's does.
                item.setSaveDialogOptions({ title: 'Save As', defaultPath: path.join(this.lastSaveDir || dir, filename) });
                savePath = path.join(dir, filename); // placeholder until confirmed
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
                // Executable / script type: the panel shows a warning and opening
                // needs a confirmed second click (P1-5).
                dangerous: isDangerousFile(path.basename(savePath)),
            };
            // A Save As download isn't a download until the user picks a
            // place: listed on its first progress (or completion) with a path,
            // and never at all if the dialog is cancelled — Chrome records
            // nothing then, where this used to leave a "Cancelled" row.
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
                    this.handles.delete(id); // the Save As dialog was cancelled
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
    /** Records newest first. Private downloads only when asked for — a normal
     *  window never lists them (private means silent). */
    getAll({ includePrivate = false } = {}) {
        return Array.from(this.items.values())
            .filter(r => includePrivate || !r.private)
            .sort((a, b) => b.startTime - a.startTime)
            .map(r => ({ ...r }));
    }
    /** Forget every private download once nothing private is open — the way a
     *  private window's history goes with it. */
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
    // confirmed (P1-5): a dangerous type (installer/script) opens only on an
    // explicit second, confirmed click. shell.openPath is never reached for one
    // otherwise, so a drive-by download can't be launched with a single stray
    // click. Returns whether the OS open was actually invoked.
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
// ── Helpers ──────────────────────────────────────────────────────────────────
/** File types that execute or install, so opening one is a security decision
 *  (P1-5). Matches the spec list in docs/chrome-ux/components/downloads.md. */
const DANGEROUS_EXT = new Set([
    'exe', 'msi', 'bat', 'cmd', 'com', 'ps1', 'scr', 'vbs', 'js', 'jar',
    'dmg', 'pkg', 'sh', 'appimage', 'deb', 'rpm',
]);
function isDangerousFile(name) {
    const ext = path.extname(String(name || '')).replace(/^\./, '').toLowerCase();
    return DANGEROUS_EXT.has(ext);
}
/** "report.pdf" → "report (1).pdf" until the name is free. */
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
instance.isDangerousFile = isDangerousFile; // pure predicate, also unit-tested
module.exports = instance;