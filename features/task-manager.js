'use strict';
// the Shift+Esc window with memory and CPU per process
// WindowManager doesn't know about it, so it has no space and uses the global theme
const path = require('path');
const { app, BrowserWindow, webContents: allWebContents } = require('electron');
const log = require('./log');

const PANEL_WIDTH = 640;
const PANEL_HEIGHT = 440;

let win = null;
let windowManager = null;

// { windowRecord, index, tab }
function tabOf(wc) {
    for (const windowRecord of windowManager?.getAllWindows?.() || []) {
        for (const [index, { view: tab }] of windowRecord.tabs?.records || []) {
            if (tab?.webContents === wc)
                return { windowRecord, index, tab };
        }
    }
    return null;
}

const tryOr = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

// metrics: from app.getAppMetrics()
// owners: [{ pid, kind: 'tab' | 'app', title, url, private }]
// slept: [{ title, url }], no process so they're listed with 0
function buildRows(metrics, owners, slept = []) {
    const byPid = new Map();
    for (const o of owners || []) {
        if (!byPid.has(o.pid))
            byPid.set(o.pid, []);
        byPid.get(o.pid).push(o);
    }
    const rows = [];
    for (const metric of metrics || []) {
        // working set counts shared pages in every process (~200 MB each), so only use it
        // if there's no privateBytes
        const kb = metric.memory?.privateBytes || metric.memory?.workingSetSize || 0;
        const memoryMb = Math.round(kb / 1024); // KB -> MB
        const cpu = Math.round((metric.cpu?.percentCPUUsage || 0) * 10) / 10;
        const owners = byPid.get(metric.pid) || [];
        const tabs = owners.filter(o => o.kind === 'tab');
        let kind;
        let title;
        if (metric.type === 'Browser') { kind = 'browser'; title = 'Browser'; }
        else if (metric.type === 'GPU') { kind = 'gpu'; title = 'GPU process'; }
        else if (tabs.length) { kind = 'tab'; title = tabs.map(t => t.title || t.url || 'Tab').join(', '); }
        else if (owners.length) { kind = 'app'; title = 'Browser interface'; }
        else if (metric.type === 'Utility') { kind = 'utility'; title = metric.name || 'Utility'; }
        else { kind = 'other'; title = metric.serviceName || metric.name || metric.type || 'Process'; }
        rows.push({
            pid: metric.pid, kind, title, mem: memoryMb, cpu,
            tabs: tabs.length, private: tabs.some(t => t.private),
            url: tabs.length === 1 ? (tabs[0].url || '') : '',
            canEnd: kind === 'tab',
        });
    }
    for (const s of slept)
        rows.push({ pid: null, kind: 'slept', title: s.title || s.url || 'Tab', mem: 0, cpu: 0, tabs: 1, private: false, url: s.url || '', canEnd: false });
    // biggest first, sleeping tabs last
    rows.sort((a, b) => (a.kind === 'slept') - (b.kind === 'slept') || b.mem - a.mem);
    return rows;
}

function snapshot() {
    const owners = [];
    const slept = [];
    for (const wc of tryOr(() => allWebContents.getAllWebContents(), [])) {
        if (tryOr(() => wc.isDestroyed(), true))
            continue;
        const pid = tryOr(() => wc.getOSProcessId(), 0);
        const t = tabOf(wc);
        if (t) {
            const url = t.windowRecord.tabs.tab(t.index)?.url || tryOr(() => wc.getURL(), '');
            const title = tryOr(() => wc.getTitle(), '') || t.tab.lazyTitle || url;
            const isPrivate = !!(t.windowRecord.tabs.tab(t.index)?.private || t.windowRecord.tabs.isPrivateWindow);
            // don't show a private tab's address
            const shown = isPrivate ? { title: 'Private tab', url: '' } : { title, url };
            if (t.tab.slept || t.tab.lazyLoaded === false || !pid)
                slept.push(shown);
            else
                owners.push({ pid, kind: 'tab', ...shown, private: isPrivate });
        }
        else if (pid) {
            owners.push({ pid, kind: 'app', title: '', url: '' });
        }
    }
    return buildRows(tryOr(() => app.getAppMetrics(), []), owners, slept);
}

// the tab shows its crash page
function endProcess(pid) {
    if (!Number.isInteger(pid))
        return false;
    let ended = false;
    for (const wc of tryOr(() => allWebContents.getAllWebContents(), [])) {
        if (tryOr(() => wc.isDestroyed(), true) || tryOr(() => wc.getOSProcessId(), 0) !== pid)
            continue;
        if (!tabOf(wc))
            return false; // only tabs, not our own UI
        try { wc.forcefullyCrashRenderer(); ended = true; }
        catch (e) { log.warn('task-manager', 'end process', e); }
    }
    return ended;
}

function open() {
    if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.focus();
        return win;
    }
    win = new BrowserWindow({
        width: PANEL_WIDTH, height: PANEL_HEIGHT, minWidth: 420, minHeight: 240,
        title: 'Task manager',
        autoHideMenuBar: true,
        show: false,
        backgroundColor: tryOr(() => require('./theme-runtime').groundOf(null), undefined) || undefined,
        icon: path.join(__dirname, process.platform === 'win32' ? '../logo-win.png' : '../logo.png'),
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload', 'task-manager-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    win.setMenuBarVisibility(false);
    win.once('ready-to-show', () => { try { win.show(); } catch (e) { log.debug('task-manager', 'show', e); } });
    win.on('closed', () => { win = null; });
    win.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'Escape' && !input.control && !input.alt && !input.meta) {
            event.preventDefault();
            try { win.close(); } catch (e) { log.debug('task-manager', 'close', e); }
        }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.loadFile(path.join(__dirname, '..', 'renderer', 'TaskManager', 'index.html'))
        .catch((e) => log.error('task-manager', 'load', e));
    return win;
}

// its IPC only answers this page
const isTaskManager = (wc) => !!(win && !win.isDestroyed() && wc === win.webContents);

function bind(manager) { windowManager = manager; }

module.exports = { open, bind, snapshot, endProcess, isTaskManager, buildRows };
