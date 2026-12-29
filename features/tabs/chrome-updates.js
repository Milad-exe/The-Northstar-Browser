'use strict';
// tells the window about a tab's title, url, icon and loading, and adds it to the history
// mixed into Tabs, `this` is the Tabs instance
const { isAppFileUrl } = require('../../app-paths');
const log = require('../log');
const i18n = require('../i18n');
const containers = require('../containers');
const faviconStore = require('../favicon-store');
const searchEngines = require('../search-engines');
const lifecycle = require('../lifecycle');
const { hooksOf } = require('./live-page');

module.exports = {
    computeDisplayTitleFor(index, fallbackTitle) {
        try {
            const tab = this.tab(index)?.view;
            if (tab && tab.lazyLoaded === false && tab.lazyTitle) {
                return tab.lazyTitle;
            }
            if (tab && tab.lazyTitle && tab.webContents && !tab.webContents.isDestroyed() && !tab.webContents.getTitle()) {
                return tab.lazyTitle;
            }
            const urlType = this.tab(index)?.url || '';
            if (urlType === 'newtab' || isAppFileUrl(urlType)) {
                return i18n.t('tab.untitled');
            }
            if (urlType === 'history') {
                return 'History';
            }
            if (urlType === 'settings') {
                return 'Settings';
            }
            if (fallbackTitle)
                return fallbackTitle;
            const t = tab && tab.webContents ? tab.webContents.getTitle() : '';
            return t || i18n.t('tab.untitled');
        }
        catch {
            return i18n.t('tab.untitled');
        }
    },
    updateWindowTitle(index, explicitTitle) {
        try {
            const title = explicitTitle || this.computeDisplayTitleFor(index);
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
                // shown in Alt+Tab and the taskbar
                const app = this.isPrivateWindow ? 'Northstar (Private)' : 'Northstar';
                this.mainWindow.setTitle(title ? `${title} — ${app}` : app);
            }
        }
        catch (e) { log.debug('tabs', 'updateWindowTitle', e); }
    },
    _watchTitle(tabIndex, tab) {
        hooksOf(tab).on('did-finish-load', () => {
            lifecycle.emit('page-navigated', { tabs: this, webContents: tab.webContents, url: tab.webContents.getURL?.() ?? '' });
            this.applyYouTubeSpaceFix(tab, tab.webContents.getURL?.() ?? '');
            const title = tab.webContents.getTitle();
            if (title) {
                tab.lazyTitle = title;
                this.sendTabUpdate(tabIndex, tab, this.tab(tabIndex)?.url || '', title);
            }
            if (tab.pageType)
                this.saveStateDebounced();
        });
    },
    sendMediaIndicators(index, tab) {
        const cap = tab.capturing || new Set();
        const capture = cap.has('camera') ? 'camera' : (cap.has('microphone') ? 'mic' : null);
        try {
            this.mainWindow.webContents.send('tab-media-indicator', {
                index, audible: !!tab.isAudible, capture,
                muted: !!tab.webContents.isAudioMuted(),
                playing: !!tab.hasPlayingMedia,
            });
        }
        catch (e) { log.debug('tabs', 'sendMediaIndicators', e); }
    },
    sendTabUpdate(tabIndex, tab, url, title, favicon) {
        let displayUrl = url;
        // the user's own name for the tab
        const custom = this.tab(tabIndex)?.label;
        let displayTitle = custom || title || this.computeDisplayTitleFor(tabIndex) || "New Tab";
        // name it after the site, not "This site can't be found"
        const standIn = custom ? null : this._standInFor(tab);
        if (standIn) {
            try { displayTitle = new URL(standIn).hostname || standIn; }
            catch (e) { log.debug('tabs', 'stand-in title', e); }
        }
        // our own pages keep their token, so the address bar can show northstar://settings etc.
        // it's empty for the new tab page and file:// urls
        const base = (typeof url === 'string' ? url.split('/')[0] : '');
        const isInternalToken = ['settings', 'bookmarks', 'history'].includes(base);
        const isBlankInternal = url === 'newtab' || (isAppFileUrl(url) && !isInternalToken);
        if (isBlankInternal) {
            displayUrl = '';
            if (custom) { /* a renamed internal tab keeps its name */ }
            else if (url && url.includes('/Settings/index.html'))
                displayTitle = 'Settings';
            else if (url && url.includes('/Bookmarks/index.html'))
                displayTitle = 'Bookmarks';
            else if (url && url.includes('/History/index.html'))
                displayTitle = 'History';
            else
                displayTitle = i18n.t('tab.untitled');
        }
        else if (isInternalToken) {
            displayUrl = url; // 'settings', 'settings/appearance', 'history', 'bookmarks'
            if (custom) { /* a renamed internal tab keeps its name */ }
            else if (base === 'settings')
                displayTitle = 'Settings';
            else if (base === 'bookmarks')
                displayTitle = 'Bookmarks';
            else if (base === 'history')
                displayTitle = 'History';
        }
        let resolvedFavicon = favicon;
        if (this.tab(tabIndex)?.private) {
            // the chrome uses the default session, so loading the icon would leak the host
            resolvedFavicon = null;
        }
        else if (!resolvedFavicon && url && url.startsWith('http')) {
            // use the icon we have, many sites don't have a /favicon.ico so guessing lost it
            // a restored tab that hasn't loaded doesn't guess
            try {
                const origin = new URL(url).origin;
                const unloaded = tab && tab.lazyLoaded === false;
                resolvedFavicon = faviconStore.getForHost(new URL(url).hostname) || (unloaded ? null : `${origin}/favicon.ico`);
            }
            catch (e) { log.debug('tabs', 'base', e); }
        }
        const ctrId = this.tab(tabIndex)?.container || null;
        this.mainWindow.webContents.send('url-updated', {
            index: tabIndex,
            url: displayUrl,
            title: displayTitle,
            favicon: resolvedFavicon,
            private: !!this.tab(tabIndex)?.private,
            container: ctrId,
            containerMeta: ctrId ? containers.getContainer(ctrId) : null,
            // so the menu knows if there's a name to reset
            hasCustomLabel: !!this.tab(tabIndex)?.label,
            // send it every time, or the page's own favicon replaces it
            icon: this.tab(tabIndex)?.icon || null,
        });
        if (tabIndex === this.activeTabIndex) {
            this.updateWindowTitle(tabIndex, displayTitle);
        }
    },
    sendLoadingState(tabIndex, loading, phase = 'loading') {
        try {
            this.mainWindow.webContents.send('tab-loading', { index: tabIndex, loading: !!loading, phase });
        }
        catch (e) { log.debug('tabs', 'sendLoadingState', e); }
    },
    sendNavigationUpdate(tabIndex) {
        if (this.records.has(tabIndex) && tabIndex === this.activeTabIndex) {
            try {
                this.mainWindow.webContents.send('navigation-updated', {
                    index: tabIndex,
                    canGoBack: this.canGoBack(tabIndex),
                    canGoForward: this.canGoForward(tabIndex)
                });
            }
            catch (error) { log.debug('tabs', 'sendNavigationUpdate', error); }
        }
    },
    updateHistoryTitle(url, title, profile = null) {
        if (!this.history || !url || isAppFileUrl(url) || url === 'newtab')
            return;
        this.history.updateTitle(url, title, profile || null)
            .catch(error => log.debug('tabs', 'updateHistoryTitle', error));
    },
    addToHistory(url, title, profile = null) {
        if (this.history && url && !isAppFileUrl(url)) {
            const searched = searchEngines.queryOf(url);
            if (searched)
                this.history.noteSearch(searched);
            const profileName = profile ? (containers.getContainer(profile)?.name || null) : null;
            this.history.addToHistory(url, title || url, profile || null, profileName).catch((e) => log.warn('tabs', 'add to history', e));
            lifecycle.emit('history-visited', { url, title, spaceId: this.spaceId || '1' });
        }
    },
};
