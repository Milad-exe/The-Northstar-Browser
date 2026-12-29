'use strict';
/**
 * Tab sleeping — Chrome's "memory saver".
 *
 * This is a COLLABORATOR, not a prototype mixin like split/glance/reader. It
 * owns its own state (the scan timer) and holds an explicit reference back to
 * the Tabs instance, rather than being spread onto Tabs.prototype and sharing
 * `this`. That is the difference worth noticing: everything it touches on Tabs
 * is named here in one place (the tab records, activeTabIndex,
 * persistence, mainWindow), so the coupling is visible and the
 * whole thing can be unit-tested against a stub Tabs. New tab subsystems should
 * prefer this shape over a mixin when they own a lifecycle of their own.
 *
 * A slept tab keeps its WebContentsView and navigation history; only the
 * renderer process is discarded. showTab()/loadUrl() revive it with a reload
 * (Tabs.wakeTab delegates here).
 */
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

    /** Put every eligible idle tab to sleep. Never sleeps: the active tab, a
     *  pinned tab, one playing/audible, one with DevTools open, an unloaded lazy
     *  tab, or a non-web page. */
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
        const eligible = new Map(); // webContents → tab index
        tabs.records.forEach(({ view: tab }, i) => {
            if (i === tabs.activeTabIndex || tab.slept)
                return;
            if (tab.lazyLoaded === false)
                return; // not loaded — nothing to free
            if (tabs.tab(i)?.pinned)
                return;
            const url = tabs.tab(i)?.url || '';
            if (!/^https?:/i.test(url))
                return; // only real web pages
            if (require('../dev-mode').isDevUrl(url))
                return; // a local dev server's tab keeps its state
            if ((tabs.tab(i)?.lastActive || 0) > cutoff)
                return;
            // Chrome-parity protections (discard_eligibility_policy.cc), cheapest
            // first and every one failing safe — flags set by the page lifecycle
            // and one cached permission lookup, so scan() stays synchronous.
            if ((tab.lastAudibleAt || 0) > Date.now() - 60_000)
                return; // kRecentlyAudible — just stopped playing sound
            if (tab.inPiP)
                return; // kPictureInPicture — video popped out
            if (tab.capturing && tab.capturing.size)
                return; // kCapturingVideo/Audio/Display — camera/mic/screen live
            if (tab.dirty)
                return; // kFormInteractions/kUserEdits — unsent typing on the page
            const perms = tabs.sitePermissions;
            if (perms) {
                const origin = perms.originOf(url);
                if (origin && perms.state(origin, 'notifications') === 'allow')
                    return; // kNotificationsEnabled — may push while backgrounded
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
        // Discarding kills the renderer PROCESS. Chromium puts same-site tabs
        // opened from each other in one process, and crashing it takes every
        // tab in it down. So a shared process is discarded only when EVERY
        // webContents in it may sleep — otherwise a heavy user's tabs of one
        // site (most of them, often) never slept at all. Fails safe: an
        // unknown pid, or a sharer that isn't an eligible tab here (another
        // window, a panel), means "don't discard".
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
                // Tell the chrome so the row shows the slept state (dotted
                // ring, dimmed favicon). Optional-chained so the stub Tabs in
                // the unit tests — no real webContents — is unaffected (P1-8).
                try { tabs.mainWindow.webContents?.send('tab-slept', { index: idx }); }
                catch (e) { log.debug('tab-sleep', 'tab-slept', e); }
            }
            try { wc.forcefullyCrashRenderer(); } // frees the whole renderer process
            catch (e) { log.debug('tab-sleep', 'discard', e); }
        }
        // How many, never which: a crash just after can be read against it.
        if (done.size)
            log.info('tab-sleep', `put ${done.size} tab(s) to sleep`);
    }

    /** Idle minutes before a tab may sleep: the setting, or 5 when the system
     *  is short of memory (under 10% free), as Chrome's memory saver does. */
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

    /** Every live webContents in `wc`'s renderer process (itself included),
     *  or null when that can't be told. */
    _processGroup(wc) {
        if (typeof wc.getOSProcessId !== 'function')
            return [wc]; // unit-test stub: no processes to share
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

    /**
     * Revive a slept tab: the renderer process is gone, so the page has to be
     * reloaded.
     *
     * Scroll position is restored on wake via the SAME path session-restore uses:
     * the last scrollY the page reported while it was active is still held in
     * its tab record (a background tab fires no scroll events, so it never
     * changed), and the tab's did-finish-load listener scrolls there when
     * `_restoreScroll` is armed. We re-arm it here — to a non-`false` value so the
     * did-navigate handler does NOT drop the stored position before the reload
     * finishes — so a woken tab lands where the user left it, not at the top.
     * (No async read of the dying renderer is needed, so the discard stays
     * unconditional and a hung page can't keep its process alive.)
     */
    wake(tab) {
        if (!tab)
            return;
        tab.slept = false;
        // Arm the did-finish-load scroll restore (no-op if nothing was saved).
        tab._restoreScroll = 'wake';
        pageGround.reset(tab); // its renderer is gone: no white card while it reloads
        try { tab.webContents.reload(); }
        catch (e) { log.debug('tab-sleep', 'wake', e); }
    }
}

module.exports = { TabSleeper };
