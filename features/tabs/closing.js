'use strict';
// closing tabs, and which one is shown next
// mixed into Tabs, `this` is the Tabs instance
const { isAppFileUrl } = require('../../app-paths');
const log = require('../log');
const lifecycle = require('../lifecycle');
const tabRecord = require('./tab-record');
const privateSessions = require('../private-session');

module.exports = {
    removeTab(index, { closed = true, keepPage = false } = {}) {
        if (this.records.has(index)) {
            const wasActive = this.activeTabIndex === index;
            const nextActive = wasActive ? this._lastUsedTabInSpace(index) : null;
            this._dropTab(index, closed, keepPage);
            if (wasActive) {
                if (nextActive !== null && this.records.has(nextActive)) {
                    this.showTab(nextActive);
                }
                else {
                    // stay in this space, even if it's empty
                    this.activeTabIndex = -1;
                    try { this.mainWindow.webContents.send('tab-switched', { index: -1 }); }
                    catch (e) { log.debug('tabs', 'removeTab', e); }
                    this._focusChromeWhenEmpty();
                }
            }
            if (this.records.size === 0)
                this._onEmptied();
            this.saveStateDebounced();
        }
    },
    removeTabWithTargetFocus(index, targetTabIndex = null) {
        if (this.records.has(index)) {
            const wasActive = this.activeTabIndex === index;
            // don't use the neighbour in the strip, it can be from another space
            const nextActive = (targetTabIndex !== null && this.records.has(targetTabIndex))
                ? targetTabIndex : this._lastUsedTabInSpace(index);
            this._dropTab(index, true);
            if (this.records.size === 0)
                this._onEmptied();
            else {
                if (wasActive) {
                    if (nextActive !== null && this.records.has(nextActive))
                        this.showTab(nextActive);
                    else {
                        // stay here, but keep the keyboard working
                        this.activeTabIndex = -1;
                        try { this.mainWindow.webContents.send('tab-switched', { index: -1 }); }
                        catch (e) { log.debug('tabs', 'removeTabWithTargetFocus', e); }
                        this._focusChromeWhenEmpty();
                    }
                }
                setTimeout(() => {
                    if (!this.mainWindow.isDestroyed()) {
                        this.mainWindow.focus();
                    }
                }, 20);
            }
            this.saveStateDebounced();
        }
    },
    // lets the page ask "Leave site?" before the tab closes
    // calls `proceed` once it's gone. a page that hangs is closed anyway
    askToClose(index, proceed) {
        const tab = this.tab(index)?.view;
        const wc = tab?.webContents;
        let pageDialogs = null;
        try { pageDialogs = require('../page-dialogs'); }
        catch (e) { log.debug('tabs', 'askToClose dialogs', e); }
        if (!tab || !wc || wc.isDestroyed() || tab.slept || tab.pageType || wc.isCrashed?.() || !pageDialogs) {
            proceed();
            return;
        }
        if (tab._askingClose)
            return; // already asking
        tab._askingClose = true;
        try { tab._closeTitle = wc.getTitle(); }
        catch (e) { log.debug('tabs', 'askToClose title', e); }
        const started = Date.now();
        let sawQuestion = false, answeredAt = 0, done = false;
        const finish = (close) => {
            if (done) return;
            done = true;
            clearInterval(poll);
            tab._askingClose = false;
            if (close && this.tab(index)?.view === tab)
                proceed();
        };
        wc.once('destroyed', () => finish(true));
        const poll = setInterval(() => {
            if (wc.isDestroyed()) return finish(true);
            const asking = pageDialogs.isWaiting(wc);
            if (asking) { sawQuestion = true; answeredAt = 0; return; }
            if (sawQuestion) {
                // they picked Stay, the page is still here
                if (!answeredAt) answeredAt = Date.now();
                else if (Date.now() - answeredAt > 400) finish(false);
                return;
            }
            if (Date.now() - started > 2500)
                finish(true); // it hangs
        }, 100);
        try { wc.close({ waitForBeforeUnload: true }); }
        catch (e) {
            log.warn('tabs', 'askToClose', e);
            finish(true);
        }
    },
    // `closed` = the user closed it, so it can be reopened
    // `keepPage` = it's moving to another window with its page running
    _dropTab(index, closed, keepPage = false) {
        this._forgetEssentialTab(index);
        if (closed)
            this.recordClosed(index);
        if (keepPage)
            this._letGoOfPage(this.tab(index).view);
        else
            this.destroyTab(this.tab(index)?.view); // also deletes a private tab's session
        tabRecord.forget(this, index);
        if (this.splitPair && this.splitPair.includes(index))
            this._clearSplit();
        lifecycle.emit('tab-closed', { tabs: this, index });
        this.navigationHistory.removeTab(index);
        this.mainWindow.webContents.send('tab-removed', {
            index: index,
            totalTabs: this.records.size
        });
    },
    // next one in the strip, or the one before. call it before removing `index`
    _neighborInOrder(index) {
        const order = this.tabOrder;
        const pos = order.indexOf(index);
        if (pos === -1)
            return null;
        for (let i = pos + 1; i < order.length; i++)
            if (this.records.has(order[i]))
                return order[i];
        for (let i = pos - 1; i >= 0; i--)
            if (this.records.has(order[i]))
                return order[i];
        return null;
    },
    // last used tab in the same space, a new background tab counts from when it was made
    _lastUsedTabInSpace(index) {
        const space = String(this.tab(index)?.workspace || this.spaceId || '1');
        let best = null, bestAt = -Infinity;
        for (const i of this.records.keys()) {
            if (i === index || String(this.tab(i)?.workspace || '1') !== space)
                continue;
            const at = this.tab(i)?.lastActive || 0;
            if (at > bestAt) { best = i; bestAt = at; }
        }
        return best;
    },
    recordClosed(index) {
        if (this.tab(index)?.private)
            return;
        if (this.tab(index)?.searchFrom != null)
            return;
        const url = this.tab(index)?.url;
        if (url && url !== 'newtab' && !isAppFileUrl(url)) {
            // -1 = first tab of its space. tabOrder has every space's tabs
            let after = null;
            try {
                const own = this.tabsInSpace(String(this.tab(index)?.workspace || this.spaceId || '1'));
                const ordered = this.tabOrder.filter(i => own.includes(i));
                const at = ordered.indexOf(index);
                if (at === 0) after = -1;
                else if (at > 0) after = ordered[at - 1];
            }
            catch (e) { log.debug('tabs', 'recordClosed anchor', e); }
            this.closedTabHistory.push({ ...tabRecord.capture(this, index), closedAt: Date.now(), after });
            if (this.closedTabHistory.length > 20)
                this.closedTabHistory.shift();
        }
    },
    destroyTab(tab) {
        if (this.findDialog?.activeTab === tab)
            this.findDialog.close(false);
        try {
            tab.webContents.audioMuted = true;
        }
        catch (e) { log.debug('tabs', 'destroyTab', e); }
        try {
            this.mainWindow.contentView.removeChildView(tab);
        }
        catch (e) { log.debug('tabs', 'destroyTab', e); }
        try {
            tab.webContents.destroy();
        }
        catch (e) { log.debug('tabs', 'destroyTab', e); }
        // wait a tick, the page has to be gone first
        if (tab.privateSession) {
            const sess = tab.privateSession;
            tab.privateSession = null;
            setImmediate(() => { try {
                privateSessions.destroyTabSession(sess);
            }
            catch (e) { log.debug('tabs', 'destroyTab', e); } });
        }
    },
    // views survive their window, so they'd keep playing
    windowClosed() {
        this.stopSaving();
        for (const [, { view }] of this.records)
            this.destroyTab(view);
    },
    // the last tab of all spaces closed, so close the window
    // wait a tick, closing tabs quickly can look empty for a moment
    _onEmptied() {
        setImmediate(() => {
            if (this.mainWindow.isDestroyed() || this.records.size !== 0)
                return;
            this.allowClose = true;
            try { this.mainWindow.close(); }
            catch (e) { log.error('tabs', 'closing the window after its last tab', e); }
        });
    },
};
