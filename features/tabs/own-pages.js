'use strict';
// tabs that show our own pages: new tab, settings, history, tab search
// mixed into Tabs, `this` is the Tabs instance
const { WebContentsView } = require('electron');
const { resolveAppFile } = require('../../app-paths');
const log = require('../log');
const preloadForPage = require('./preload-for-page');
const { isTrustedInternalUrl } = require('../ipc-guard');
const UserAgent = require('../user-agent');
const tabRecord = require('./tab-record');
const { hooksOf } = require('./live-page');
const { INTERNAL_PAGES } = require('./internal-page');

module.exports = {
    // needs its own tab, Settings has a privileged preload that's picked when the tab is made
    // `replaceActive` is only for a northstar:// url typed in the address bar
    openInternalPage(type, section = null, replaceActive = false, { background = false } = {}) {
        const page = INTERNAL_PAGES[type];
        if (!page)
            return null;
        // a normal tab because you browse from it, so it needs the space's session and extensions
        if (type === 'home') {
            if (replaceActive && this.records.has(this.activeTabIndex)) {
                this.navigationHistory.addEntry(this.activeTabIndex, 'home');
                this._loadNewTabPage(this.activeTabIndex);
                return this.activeTabIndex;
            }
            return this.openNewTabPage();
        }
        const activeIdx = this.activeTabIndex;
        const canReplace = replaceActive && this.records.has(activeIdx);
        const newIdx = this.createTabWithPage(page.file, type, page.title, {
            section,
            insertAfter: canReplace ? activeIdx : null,
            background: background && !canReplace,
        });
        if (canReplace && newIdx !== activeIdx)
            this.removeTab(activeIdx);
        return newIdx;
    },
    createTabWithPage(pagePath, pageType, pageTitle, opts = {}) {
        const section = opts.section || null;
        const tabIndex = this.nextTabIndex;
        this.nextTabIndex++;
        const tab = new WebContentsView({
            webPreferences: {
                autoplayPolicy: 'user-gesture-required',
                preload: preloadForPage(pageType),
                contextIsolation: true,
                nodeIntegration: false
            }
        });
        try { tab.setBorderRadius(this._pageRadius()); } catch (e) { log.debug('tabs', 'createTabWithPage', e); }
        this.mainWindow.contentView.addChildView(tab);
        tab.webContents.loadFile(resolveAppFile(pagePath), section ? { hash: section } : undefined);
        tab.pageType = pageType;
        this._keepInternal(tabIndex, tab);
        this.raiseFloatingViews();
        UserAgent.setupTab(tab);
        this._applyTabBackground(tab, pageType);
        // not registered with extensions, content scripts can't run on file://
        // and 1Password logged an error for each of these tabs over and over
        const bounds = this.getTabBounds();
        tab.setBounds(bounds);
        tab.lazyTitle = pageTitle || pageType;
        const token = section ? `${pageType}/${section}` : pageType;
        // w/o the space it would show up in space 1
        tabRecord.add(this, tabIndex, tab, { url: token, workspace: this.spaceId });
        // `insertAfter`: a tab index, -1 = front, missing = end
        const afterPos = (opts.insertAfter != null) ? this.tabOrder.indexOf(opts.insertAfter) : -1;
        if (opts.insertAfter === -1)
            this.tabOrder.unshift(tabIndex);
        else if (afterPos !== -1)
            this.tabOrder.splice(afterPos + 1, 0, tabIndex);
        else
            this.tabOrder.push(tabIndex);
        // `background`: don't switch to it
        const background = !!opts.background && this.records.has(this.activeTabIndex);
        if (background)
            tab.setVisible(false);
        else
            this.activeTabIndex = tabIndex;
        this.navigationHistory.initializeTab(tabIndex, token);
        this.setupTabListeners(tabIndex, tab);
        this.mainWindow.webContents.send('tab-created', {
            index: tabIndex,
            title: pageTitle || pageType,
            totalTabs: this.records.size,
            afterIndex: opts.insertAfter === -1 || afterPos !== -1 ? opts.insertAfter : null,
            workspace: this.spaceId,
            active: !background,
        });
        this.sendTabUpdate(tabIndex, tab, token, pageTitle);
        if (!background)
            this.showTab(tabIndex);
        this._watchTitle(tabIndex, tab);
        return tabIndex;
    },
    openNewTabPage(isPrivate = false, mode = null) {
        const idx = this.createTab(null, true, !!isPrivate);
        this.navigationHistory.initializeTab(idx, 'home'); // so Back returns here
        this._loadNewTabPage(idx, mode);
        return idx;
    },
    // the hash tells the page what to do: `private` = show no history, `tabs` = tab search
    _loadNewTabPage(index, mode = null) {
        const tab = this.tab(index)?.view;
        if (!tab)
            return;
        const priv = this.tab(index)?.private || this.isPrivateWindow;
        const hash = [priv ? 'private' : '', mode === 'tabs' ? 'tabs' : ''].filter(Boolean).join(',');
        try {
            tab.setNavigatingProgrammatically?.(true);
            tab.webContents.loadFile(resolveAppFile(INTERNAL_PAGES.home.file), hash ? { hash } : undefined);
        }
        catch (e) { log.warn('tabs', '_loadNewTabPage', e); }
        this.updateTab(index, { url: 'home' });
        this.sendTabUpdate(index, tab, 'home', INTERNAL_PAGES.home.title);
    },
    // for a tab that's about to get a url, a new tab you asked for uses openNewTabPage
    // the 'newtab' url is about:blank. the view is see-through, so you see the chrome behind it
    _loadBlank(tab) {
        try { tab.webContents.loadURL('about:blank'); }
        catch (e) { log.debug('tabs', '_loadBlank', e); }
    },
    // the new tab page in its #tabs mode. closes itself on Enter or Esc
    // and doesn't go into recently closed
    openTabSearch() {
        const from = this.activeTabIndex;
        // already open
        if (this.tab(from)?.searchFrom != null)
            return from;
        const idx = this.openNewTabPage(false, 'tabs');
        this.updateTab(idx, { searchFrom: from });
        return idx;
    },
    // `target` = tab to switch to, null = back to where the search was opened from
    finishTabSearch(searchIdx, target = null) {
        const from = this.tab(searchIdx)?.searchFrom;
        if (from == null)
            return false;
        const dest = (target != null && this.records.has(target)) ? target : from;
        this.removeTabWithTargetFocus(searchIdx, this.records.has(dest) ? dest : null);
        if (this.records.has(dest) && this.activeTabIndex !== dest)
            this.showTab(dest);
        return true;
    },
    // its preload is privileged, so it must never load anything else. links open in a new tab
    _keepInternal(tabIndex, tab) {
        const stayInternal = (event, url) => {
            if (isTrustedInternalUrl(url))
                return;
            event.preventDefault();
            try { this.openUrlInNormalTab(tabIndex, url); }
            catch (e) { log.debug('tabs', 'page tab link out', e); }
        };
        hooksOf(tab).on('will-navigate', stayInternal);
        hooksOf(tab).on('will-redirect', stayInternal);
    },
};
