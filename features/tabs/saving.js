'use strict';
// saves the window's tabs, so they come back after a restart
// mixed into Tabs, `this` is the Tabs instance
const log = require('../log');
const sessionRecovery = require('../session-recovery');
const tabRecord = require('./tab-record');

module.exports = {
    // only pinned tabs, unless "Restore previous session" is on. `all` ignores the setting
    buildSerializableState({ all = false } = {}) {
        const includeAll = all || !!(this.persistence && this.persistence.getPersistMode());
        const order = this.tabOrder.length ? this.tabOrder : Array.from(this.records.keys());
        // don't save blank tabs, or an empty one is there on every launch
        const isBlankNewTab = (idx) =>
            !this._essentialHomeOfTab(idx) && (this.tab(idx)?.url || 'newtab') === 'newtab';
        const selected = (includeAll
            ? order.filter(idx => !this.tab(idx)?.private)
            : order.filter(idx => this.tab(idx)?.pinned && !this.tab(idx)?.private))
            .filter(idx => !isBlankNewTab(idx));
        const keepHistory = this.persistence?.get('restoreTabHistory') !== false;
        const tabs = selected.map((idx) => tabRecord.sessionRow(this, idx, { keepHistory }));
        // position in the saved list, some tabs were left out
        const activeOrdinal = Math.max(0, selected.indexOf(this.activeTabIndex));
        return { tabs, activeIndex: activeOrdinal, persistAllTabs: includeAll, profile: this.spaceId, activeWorkspace: this.spaceId, folders: this.folders.map(f => ({ ...f })) };
    },
    // closed by hand, so a save that's still waiting shouldn't bring it back
    stopSaving() {
        this.closed = true;
        clearTimeout(this.saveTimer);
    },
    saveStateDebounced() {
        if (!this.persistence || this.closed)
            return;
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            try {
                this.persistence.saveWindowState(this.windowKey, this.buildSerializableState());
                // kept in case of a crash
                const lost = !this.isPrivateWindow && !this.persistence.getPersistMode();
                sessionRecovery.record(this.windowKey, lost ? this.buildSerializableState({ all: true }) : null);
            }
            catch (e) { log.debug('tabs', 'saveStateDebounced', e); }
        }, 200);
    },
};
