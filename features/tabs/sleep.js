'use strict';
// frees the renderer of tabs you haven't used for a while
// the view and its history stay, showing the tab reloads it
// if any check fails, leave the tab alone
const log = require('../log');
const pageGround = require('./page-ground');

const SCAN_INTERVAL_MS = 60_000;
const DEFAULT_MINUTES = 30;
const LOW_MEMORY_FRACTION = 0.1;
const PRESSURE_MINUTES = 5;

class TabSleeper {
    constructor(tabs) {
        this.tabs = tabs;
        this.timer = null;
    }

    start() {
        if (this.timer)
            return;
        this.timer = setInterval(() => {
            try { this.scan(); }
            catch (e) { log.debug('tab-sleep', 'scan', e); }
        }, SCAN_INTERVAL_MS);
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    scan() {
        const tabs = this.tabs;
        if (!tabs.mainWindow || tabs.mainWindow.isDestroyed()) {
            this.stop();
            return;
        }
        const p = tabs.persistence;
        if (p && p.get('tabSleepEnabled') === false)
            return;
        const cutoff = Date.now() - this._sleepMinutes(p) * 60_000;
        const eligible = new Map(); // webContents -> tab index
        tabs.records.forEach(({ view: tab }, i) => {
            if (i === tabs.activeTabIndex || tab.slept)
                return;
            if (tab.lazyLoaded === false)
                return; // not loaded, nothing to free
            if (tabs.tab(i)?.pinned)
                return;
            const url = tabs.tab(i)?.url || '';
            if (!/^https?:/i.test(url))
                return; // only web pages
            if (require('../dev-mode').isDevUrl(url))
                return; // localhost, keep its state
            if ((tabs.tab(i)?.lastActive || 0) > cutoff)
                return;
            // cheapest checks first
            if ((tab.lastAudibleAt || 0) > Date.now() - 60_000)
                return; // just stopped playing sound
            if (tab.inPiP)
                return; // picture-in-picture
            if (tab.capturing && tab.capturing.size)
                return; // camera, mic or screen in use
            if (tab.dirty)
                return; // something typed in a form
            const perms = tabs.sitePermissions;
            if (perms) {
                const origin = perms.originOf(url);
                if (origin && perms.state(origin, 'notifications') === 'allow')
                    return; // may show notifications in the background
            }
            try {
                const wc = tab.webContents;
                if (!wc || wc.isDestroyed() || wc.isCrashed())
                    return;
                if (tab.hasPlayingMedia || wc.isCurrentlyAudible())
                    return;
                if (wc.isDevToolsOpened())
                    return;
                eligible.set(wc, i);
            }
            catch (e) { log.debug('tab-sleep', 'scan tab', e); }
        });
        // tabs of the same site can share a process and this kills all of them
        // so only do it if every page in it may sleep
        const done = new Set();
        for (const wc of eligible.keys()) {
            if (done.has(wc))
                continue;
            const group = this._processGroup(wc);
            if (!group || group.some((other) => !eligible.has(other)))
                continue;
            for (const other of group) {
                done.add(other);
                const idx = eligible.get(other);
                const tab = tabs.tab(idx)?.view;
                if (!tab)
                    continue;
                tab.slept = true;
                // dotted ring around its favicon. ?. because the tests have no webContents
                try { tabs.mainWindow.webContents?.send('tab-slept', { index: idx }); }
                catch (e) { log.debug('tab-sleep', 'tab-slept', e); }
            }
            try { wc.forcefullyCrashRenderer(); } // kills the whole process
            catch (e) { log.debug('tab-sleep', 'discard', e); }
        }
        // only how many, in case it crashes right after
        if (done.size)
            log.info('tab-sleep', `put ${done.size} tab(s) to sleep`);
    }

    // minutes. 5 if less than 10% of the memory is free
    _sleepMinutes(p) {
        const mins = Math.max(1, Number(p?.get('tabSleepMinutes')) || DEFAULT_MINUTES);
        try {
            const os = require('os');
            if (os.freemem() / os.totalmem() < LOW_MEMORY_FRACTION)
                return Math.min(mins, PRESSURE_MINUTES);
        }
        catch (e) { log.debug('tab-sleep', 'free memory', e); }
        return mins;
    }

    // including itself, null if we can't tell
    _processGroup(wc) {
        if (typeof wc.getOSProcessId !== 'function')
            return [wc]; // in the tests, no real process
        let pid = 0;
        try { pid = wc.getOSProcessId(); }
        catch (e) { log.debug('tab-sleep', 'pid', e); }
        if (!pid)
            return null;
        try {
            const { webContents } = require('electron');
            return webContents.getAllWebContents().filter((other) => {
                if (other === wc)
                    return true;
                if (other.isDestroyed() || other.isCrashed())
                    return false;
                try { return other.getOSProcessId() === pid; }
                catch { return false; }
            });
        }
        catch (e) {
            log.debug('tab-sleep', 'process check', e);
            return null;
        }
    }

    // the page reloads and scrolls back to where it was
    // anything but false in _restoreScroll keeps did-navigate from dropping the position
    wake(tab) {
        if (!tab)
            return;
        tab.slept = false;
        tab._restoreScroll = 'wake';
        pageGround.reset(tab); // so it doesn't flash white while reloading
        try { tab.webContents.reload(); }
        catch (e) { log.debug('tab-sleep', 'wake', e); }
    }
}

module.exports = { TabSleeper };
