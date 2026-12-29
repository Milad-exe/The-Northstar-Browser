'use strict';
/**
 * Periodic reload ("Reload every…" on a tab's right-click menu): reload one
 * tab on a fixed interval — a dashboard, a status page, a ticket queue.
 *
 * A COLLABORATOR like the sleeper (features/tabs/sleep.js): it owns one timer
 * per tab and names what it reads off Tabs (the tab records). It is session-only, like
 * Vivaldi's: a restart starts every tab with it off.
 *
 * A reload never throws work away: a tab with unsaved form input (tab.dirty),
 * asleep, or not yet loaded is skipped that round, and tried again next time.
 */
const log = require('../log');

/** The intervals the menu offers, in seconds. */
const CHOICES = Object.freeze([30, 60, 300, 900]);

class AutoReloader {
    constructor(tabs) {
        this.tabs = tabs;
        this.timers = new Map(); // tab index → { secs, timer, nextAt }
    }

    /** Tell the chrome when the next reload is, for the row's countdown. */
    _notify(index) {
        const t = this.timers.get(index);
        try {
            const wc = this.tabs.mainWindow?.webContents;
            if (wc && !wc.isDestroyed?.())
                wc.send('tab-auto-reload', { index, secs: t?.secs || 0, nextAt: t?.nextAt || 0 });
        }
        catch (e) { log.debug('auto-reload', 'notify', e); }
    }

    /** Seconds between reloads for `index`, or 0 when off. */
    get(index) {
        return this.timers.get(index)?.secs || 0;
    }

    /** Reload `index` every `secs` seconds; 0 (or anything not offered) turns it off. */
    set(index, secs) {
        this.clear(index);
        secs = Number(secs);
        if (!CHOICES.includes(secs) || !this.tabs.records.has(index))
            return 0;
        const timer = setInterval(() => {
            const t = this.timers.get(index);
            if (t) t.nextAt = Date.now() + secs * 1000;
            this.tick(index);
            if (this.timers.has(index)) this._notify(index);
        }, secs * 1000);
        timer.unref?.();
        this.timers.set(index, { secs, timer, nextAt: Date.now() + secs * 1000 });
        this._notify(index);
        return secs;
    }

    clear(index) {
        const t = this.timers.get(index);
        if (t) {
            clearInterval(t.timer);
            this.timers.delete(index);
            this._notify(index);
        }
    }

    clearAll() {
        for (const index of [...this.timers.keys()])
            this.clear(index);
    }

    tick(index) {
        const tab = this.tabs.tab(index)?.view;
        if (!tab || this.tabs.mainWindow?.isDestroyed?.()) {
            this.clear(index); // closed without telling us
            return false;
        }
        if (tab.slept || tab.lazyLoaded === false || tab.dirty)
            return false;
        try {
            const wc = tab.webContents;
            if (!wc || wc.isDestroyed())
                return false;
            wc.reload();
            return true;
        }
        catch (e) {
            log.warn('auto-reload', 'reload', e);
            return false;
        }
    }
}

module.exports = { AutoReloader, CHOICES };
