'use strict';
/**
 * Auto-archive: a tab you haven't looked at for a while closes itself and
 * goes on the shelf (features/tab-shelf.js), where tab search finds it again.
 * Arc's archive, opt-in here: Settings › General › "Archive unused tabs"
 * (`tabArchiveHours`, 0 = off).
 *
 * A COLLABORATOR like the sleeper (features/tabs/sleep.js), with the same
 * fail-safe rule: any doubt means "keep the tab". Never archived: the active
 * tab, pinned tabs and Essentials, private tabs, tabs in split view, tabs
 * playing or recently playing sound, picture-in-picture, capture, unsaved
 * form input, and anything that isn't a web page.
 *
 * "Unused" counts from the last time the tab was shown in this run
 * (its record's lastActive), so a restart gives every tab a fresh clock.
 */
const log = require('../log');

const SCAN_INTERVAL_MS = 5 * 60_000;
const HOURS = Object.freeze([0, 12, 24, 168]); // the choices Settings offers

class TabArchiver {
    constructor(tabs, shelf = require('../tab-shelf')) {
        this.tabs = tabs;
        this.shelf = shelf;
        this.timer = null;
    }

    start() {
        if (this.timer)
            return;
        this.timer = setInterval(() => {
            try { this.scan(); }
            catch (e) { log.warn('tab-archive', 'scan', e); }
        }, SCAN_INTERVAL_MS);
        this.timer.unref?.();
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    hours() {
        const h = Number(this.tabs.persistence?.get('tabArchiveHours')) || 0;
        return HOURS.includes(h) ? h : 0;
    }

    /** May tab `i` be archived now? Closable, and unused since `cutoff`. */
    isEligible(i, cutoff, now = Date.now()) {
        const at = this.tabs.tab(i)?.lastActive;
        return at != null && at <= cutoff && this.isClosable(i, now); // unknown counts as just used
    }

    /** Can tab `i` close without losing anything? (Pure checks on Tabs state;
     *  fails safe. Tidy asks this too: features/tabs/tidy.js.) */
    isClosable(i, now = Date.now()) {
        const tabs = this.tabs;
        const tab = tabs.tab(i)?.view;
        if (!tab || i === tabs.activeTabIndex)
            return false;
        if (tabs.isPrivateWindow || tabs.tab(i)?.private || tab.isPrivate)
            return false;
        if (tabs.tab(i)?.pinned)
            return false;
        try { if (tabs.essentialKeyOfTab?.(i) != null) return false; }
        catch { return false; }
        if (tabs.splitPair && tabs.splitPair.includes(i))
            return false;
        const url = tabs.tab(i)?.url || '';
        if (!/^https?:/i.test(url))
            return false;
        if (require('../dev-mode').isDevUrl(url))
            return false; // a local dev server's tab is work in progress
        if (tab.dirty || tab.inPiP || (tab.capturing && tab.capturing.size))
            return false;
        if ((tab.lastAudibleAt || 0) > now - 60 * 60_000 || tab.hasPlayingMedia)
            return false;
        try {
            const wc = tab.webContents;
            if (wc && !wc.isDestroyed() && (wc.isCurrentlyAudible?.() || wc.isDevToolsOpened?.()))
                return false;
        }
        catch { return false; }
        return true;
    }

    /** Archive every eligible idle tab. Returns the indexes archived. */
    scan(now = Date.now()) {
        const tabs = this.tabs;
        if (!tabs.mainWindow || tabs.mainWindow.isDestroyed?.()) {
            this.stop();
            return [];
        }
        const h = this.hours();
        if (!h)
            return [];
        const cutoff = now - h * 3600_000;
        const done = [];
        for (const i of [...tabs.records.keys()]) {
            if (!this.isEligible(i, cutoff, now))
                continue;
            const tab = tabs.tab(i)?.view;
            let title = tab.lazyTitle || '';
            try { title = tab.webContents?.getTitle?.() || title; }
            catch (e) { log.debug('tab-archive', 'title', e); }
            const entry = this.shelf.archive({ url: tabs.tab(i)?.url, title, space: tabs.tab(i)?.workspace ?? tabs.spaceId });
            if (!entry)
                continue;
            try {
                tabs.removeTab(i);
                done.push(i);
            }
            catch (e) {
                log.warn('tab-archive', 'close archived tab', e);
                this.shelf.take(entry.id); // it's still open: don't list it twice
            }
        }
        if (done.length)
            log.info('tab-archive', `archived ${done.length} unused tab(s)`);
        return done;
    }
}

module.exports = { TabArchiver, HOURS };
