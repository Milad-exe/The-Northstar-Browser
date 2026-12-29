'use strict';
// "Reload every..." for a tab. not saved, so it's off after a restart
// skips a round if the tab has unsaved input or isn't loaded
const log = require('../log');

// seconds
const CHOICES = Object.freeze([30, 60, 300, 900]);

class AutoReloader {
    constructor(tabs) {
        this.tabs = tabs;
        this.timers = new Map(); // tab index -> { secs, timer, nextAt }
    }

    // for the countdown on the tab
    _notify(index) {
        const t = this.timers.get(index);
        try {
            const wc = this.tabs.mainWindow?.webContents;
            if (wc && !wc.isDestroyed?.())
                wc.send('tab-auto-reload', { index, secs: t?.secs || 0, nextAt: t?.nextAt || 0 });
        }
        catch (e) { log.debug('auto-reload', 'notify', e); }
    }

    // 0 = off
    get(index) {
        return this.timers.get(index)?.secs || 0;
    }

    // 0 or anything not in CHOICES turns it off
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
            this.clear(index); // it closed w/o telling us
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
