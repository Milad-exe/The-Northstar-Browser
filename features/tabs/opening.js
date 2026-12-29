'use strict';
// opening new tabs, and where in the strip they go
// mixed into Tabs, `this` is the Tabs instance
const log = require('../log');
const i18n = require('../i18n');
const containers = require('../containers');
const tabRecord = require('./tab-record');

module.exports = {
    createTab(insertAfterIndex = null, shouldActivate = true, isPrivate = false, containerId = null) {
        const tabIndex = this.nextTabIndex;
        this.nextTabIndex++;
        const makePrivate = isPrivate || this.isPrivateWindow;
        const container = (!makePrivate && containerId != null) ? String(containerId) : null;
        const tab = this._buildPageView('newtab', { makePrivate, container, blank: true });
        tabRecord.add(this, tabIndex, tab, {
            workspace: this.spaceId, container, private: makePrivate, lastActive: Date.now(),
        });
        tab.isPrivate = makePrivate;
        tab.containerId = container;
        // -1 = front, null = end, else after that tab and the ones opened from it
        const related = (insertAfterIndex !== null && insertAfterIndex !== undefined && insertAfterIndex !== -1
            && this.tabOrder.includes(insertAfterIndex)) ? insertAfterIndex : null;
        if (related !== null)
            insertAfterIndex = this._relatedAnchor(related);
        const afterPos = (insertAfterIndex !== null && insertAfterIndex !== undefined && insertAfterIndex !== -1)
            ? this.tabOrder.indexOf(insertAfterIndex)
            : -1;
        if (insertAfterIndex === -1) {
            this.tabOrder.unshift(tabIndex);
        }
        else if (afterPos !== -1) {
            this.tabOrder.splice(afterPos + 1, 0, tabIndex);
        }
        else {
            this.tabOrder.push(tabIndex);
        }
        const previousActiveTabIndex = this.activeTabIndex;
        if (shouldActivate) {
            this.activeTabIndex = tabIndex;
            // activeTabIndex is set before showTab runs, so remember where we came from
            this._pendingPrevActive = previousActiveTabIndex;
        }
        this.navigationHistory.initializeTab(tabIndex, 'newtab');
        this.setupTabListeners(tabIndex, tab);
        if (related !== null)
            this._noteChild(related, tabIndex);
        this.mainWindow.webContents.send('tab-created', {
            index: tabIndex,
            title: i18n.t('tab.untitled'),
            totalTabs: this.records.size,
            afterIndex: insertAfterIndex === -1 ? -1 : (afterPos !== -1 ? insertAfterIndex : null),
            active: shouldActivate,
            private: makePrivate,
            container: container,
            containerColor: container ? containers.colorFor(container) : null,
            containerMeta: container ? containers.getContainer(container) : null,
            workspace: this.spaceId,
            // its tile shows it, so there's never a row for it
            essential: !!this._creatingEssential,
        });
        if (shouldActivate) {
            this.showTab(tabIndex);
        }
        else {
            const activeTab = this.tab(previousActiveTabIndex)?.view;
            if (activeTab) {
                activeTab.setVisible(true);
            }
            // muted and paused until you look at it, showTab clears both
            tab.mutedUntilShown = true;
            tab.bgHoldMedia = true;
            try { tab.webContents.audioMuted = true; } catch (e) { log.debug('tabs', 'mute a tab opened behind', e); }
        }
        this.saveStateDebounced();
        this.sendTabUpdate(tabIndex, tab, '', i18n.t('tab.untitled'));
        this._watchTitle(tabIndex, tab);
        return tabIndex;
    },
    createLazyTab(url, title, isPinned, isPrivate = false, insertAfterActive = false, eager = false, containerId = null, spaceId = null) {
        const tabIndex = this.nextTabIndex;
        this.nextTabIndex++;
        const makePrivate = isPrivate || this.isPrivateWindow;
        // a restore passes the space the tab was in
        const space = spaceId ? String(spaceId) : this.spaceId;
        // fixed when the tab is made, private tabs don't have one
        const container = (!makePrivate && containerId != null && String(containerId) !== '') ? String(containerId) : null;
        const tab = this._buildPageView(url, { makePrivate, container, workspace: space });
        tabRecord.add(this, tabIndex, tab, {
            url: url || 'newtab', workspace: space, container,
            private: makePrivate, pinned: !!isPinned, lastActive: Date.now(),
        });
        // next to the current tab if the user opened it, else at the end so a restore keeps its order
        const opener = (insertAfterActive && this.tabOrder.includes(this.activeTabIndex))
            ? this.activeTabIndex : null;
        const afterIdx = opener !== null ? this._relatedAnchor(opener) : null;
        const afterPos = afterIdx !== null ? this.tabOrder.indexOf(afterIdx) : -1;
        if (afterPos !== -1)
            this.tabOrder.splice(afterPos + 1, 0, tabIndex);
        else
            this.tabOrder.push(tabIndex);
        tab.isPrivate = makePrivate;
        tab.containerId = container;
        if (opener !== null)
            this._noteChild(opener, tabIndex);
        tab.lazyLoaded = false;
        let tempTitle = title || url || i18n.t('tab.untitled');
        if ((!title || title === i18n.t('tab.untitled') || title === 'New Tab' || title === '') && url && url.startsWith('http')) {
            try {
                tempTitle = new URL(url).hostname;
            }
            catch (e) { log.debug('tabs', 'afterIdx', e); }
        }
        tab.lazyTitle = tempTitle;
        // only a session restore gets here, reconnect it with its Essential
        // or the tile would open the page a second time
        if (!eager)
            this._scheduleEssentialRebind();
        this.navigationHistory.initializeTab(tabIndex, url || 'newtab');
        this.setupTabListeners(tabIndex, tab);
        this._watchTitle(tabIndex, tab);
        this.mainWindow.webContents.send('tab-created', {
            index: tabIndex,
            title: tab.lazyTitle,
            // it isn't loaded, so there won't be a url update. send it now
            url: this.tab(tabIndex)?.url || '',
            totalTabs: this.records.size,
            afterIndex: afterPos !== -1 ? afterIdx : null,
            active: false,
            private: makePrivate,
            container: container,
            containerColor: container ? containers.colorFor(container) : null,
            containerMeta: container ? containers.getContainer(container) : null,
            workspace: space,
        });
        this.sendTabUpdate(tabIndex, tab, url || 'newtab', tab.lazyTitle);
        // load it now but muted, sites like YouTube wait with playing until you look
        // a restore doesn't do this, 20 tabs at startup is too much
        if (eager && /^(view-source:)?https?:/i.test(url || '')) {
            tab.lazyLoaded = true;
            tab.mutedUntilShown = true;
            tab.bgHoldMedia = true; // no autoplay until you look at it
            try {
                tab.webContents.audioMuted = true;
            }
            catch (e) { log.debug('tabs', 'afterIdx', e); }
            try {
                tab.webContents.loadURL(url);
            }
            catch (e) { log.debug('tabs', 'afterIdx', e); }
        }
        return tabIndex;
    },
    // `afterIndex`: -1 = front, null = end
    // for drops on the strip, so it doesn't count as opened from another tab
    openUrlAt(url, afterIndex, folder, activate = true) {
        this._openerChain = null;
        const idx = this.createTab(afterIndex, activate, false);
        this._openerChain = null;
        this.setTabFolder(idx, folder);
        this.loadUrl(idx, url);
        return idx;
    },
    // `afterIndex` is the tab it goes after
    openUrlInNormalTab(afterIndex, url) {
        const idx = this.createTab(afterIndex);
        this.loadUrl(idx, url);
        return idx;
    },
    // a new container named after the site, so its logins are separate
    openIsolatedInstance(url, insertAfterIndex = null) {
        const c = containers.createForUrl(url, this.spaceId);
        return this.openInContainer(url, c.id, insertAfterIndex);
    },
    openInContainer(url, containerId, insertAfterIndex = null) {
        const idx = this.createTab(insertAfterIndex, true, false, containerId);
        if (url)
            this.loadUrl(idx, url);
        return idx;
    },
    // a tab can't change container, its session is fixed when it's made. open a new one instead
    // has to be the default session, or the network's sign-in cookie doesn't apply to other tabs
    openCaptivePortalSignIn(url) {
        try {
            if (!this.mainWindow || this.mainWindow.isDestroyed())
                return;
            const idx = this.createTab(this.activeTabIndex, true, false);
            this.loadUrl(idx, url || 'http://neverssl.com/');
            // say why this tab appeared. no id, so it isn't remembered for the next network
            try {
                this.mainWindow.webContents.send('notice', {
                    text: i18n.t('notice.captivePortal'),
                });
            }
            catch (e) { log.debug('tabs', 'openCaptivePortalSignIn', e); }
        }
        catch (e) { log.debug('tabs', 'openCaptivePortalSignIn', e); }
    },
    // after the opener, or after the last tab you opened from it, so they stay in order
    _relatedAnchor(opener) {
        const c = this._openerChain;
        if (c && c.opener === opener && c.last !== opener && this.tabOrder.includes(c.last)
            && this.tabOrder.indexOf(c.last) > this.tabOrder.indexOf(opener))
            return c.last;
        return opener;
    },
    // also puts it in the opener's folder
    _noteChild(opener, child) {
        this._openerChain = { opener, last: child };
        const folder = this.tab(opener)?.folder;
        if (folder && !this.tab(child)?.pinned) {
            this.updateTab(child, { folder });
            // wait until the chrome has made its row
            setImmediate(() => this.broadcastFolders());
        }
    },
};
