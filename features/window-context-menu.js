const log = require('./log');
const i18n = require('./i18n');
class WindowContextMenu {
    window; // BrowserWindow the menu belongs to
    windowManager;
    contextTemplate; // Electron MenuItem template being built
    constructor(window, params, windowManager) {
        this.window = window;
        this.windowManager = windowManager;
        this.contextTemplate = [];
        this.addSelectionItems(params);
        this.addEditableItems(params);
        this.addTabItems(params);
        this.addTabBarItems(params);
    }
    getTemplate() {
        return this.contextTemplate;
    }
    sep() {
        const last = this.contextTemplate[this.contextTemplate.length - 1];
        if (last && last.type !== 'separator') {
            this.contextTemplate.push({ type: 'separator' });
        }
    }
    /* An editing row: `role` for a native menu, click() for the app's overlay
       menu, which never runs a role (so these rows used to do nothing). */
    edit(label, role, enabled) {
        const wc = this.window.webContents;
        return {
            label, role, enabled: enabled !== false,
            click: () => { try { wc[role](); } catch (e) { log.debug('window-context-menu', role, e); } },
        };
    }
    /* "Paste and go to <address>" / "Paste and search for “text”": put the
       clipboard in the address bar and submit it, as the omnibox's own Enter
       would. Absent when the clipboard has no text. */
    pasteAndGo() {
        let text = '';
        try { text = require('electron').clipboard.readText().trim(); }
        catch (e) { log.debug('window-context-menu', 'clipboard', e); }
        if (!text)
            return [];
        const oneLine = text.replace(/\s+/g, ' ');
        // A scheme, a dotted host name, an IPv4 address or host:port.
        const looksLikeUrl = !/\s/.test(text) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)
            || /^[^\s/]+\.[a-z]{2,}(\/|$|:)/i.test(text)
            || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(text)
            || /^[a-z0-9-]+:\d+(\/|$)/i.test(text)
            || /^localhost(:|\/|$)/i.test(text));
        const show = oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine;
        const wc = this.window.webContents;
        return [{
            label: looksLikeUrl ? `Paste and go to ${show}` : `Paste and search for “${show}”`,
            click: () => {
                try { wc.send('omnibox:paste-and-go', oneLine); }
                catch (e) { log.debug('window-context-menu', 'paste and go', e); }
            },
        }];
    }
    getWindowData() {
        return this.windowManager.getWindowByWebContents(this.window.webContents);
    }
    addSelectionItems(params) {
        if (!params.selectionText)
            return;
        // Skip in editable fields — Cut/Copy/Paste from addEditableItems covers it
        if (params.isEditable)
            return;
        const windowData = this.getWindowData();
        // The engine the address bar uses (as the page menu does) — this said
        // Google and went to Google whatever the default was.
        const engines = require('./search-engines');
        let engine = null;
        try { engine = engines.byId(windowData?.tabs?.persistence?.get('searchEngine') || 'google'); }
        catch (e) { log.debug('window-context-menu', 'engine', e); }
        engine = engine || engines.byId('google');
        const text = params.selectionText;
        this.contextTemplate.push({
            ...this.edit('Copy', 'copy', params.editFlags.canCopy),
        }, {
            label: `Search ${engine.name} for “${text.slice(0, 40)}${text.length > 40 ? '…' : ''}”`,
            click: () => {
                if (!windowData)
                    return;
                const newIndex = windowData.tabs.createTab(windowData.tabs.activeTabIndex, true);
                windowData.tabs.loadUrl(newIndex, engines.buildUrl(engine, text));
            },
        });
    }
    addEditableItems(params) {
        if (!params.isEditable)
            return;
        this.sep();
        const f = params.editFlags || {};
        const omnibox = params.targetElementId === 'searchBar';
        this.contextTemplate.push(this.edit('Undo', 'undo', f.canUndo), this.edit('Redo', 'redo', f.canRedo), { type: 'separator' }, this.edit('Cut', 'cut', f.canCut), this.edit('Copy', 'copy', f.canCopy), this.edit('Paste', 'paste', f.canPaste));
        if (omnibox)
            this.contextTemplate.push(...this.pasteAndGo(), this.edit('Delete', 'delete', f.canDelete));
        this.contextTemplate.push({ type: 'separator' }, this.edit('Select all', 'selectAll', true));
        if (omnibox) {
            this.contextTemplate.push({ type: 'separator' }, {
                label: 'Manage search engines',
                click: () => { try { this.getWindowData()?.tabs?.openInternalPage('settings', 'general'); } catch (e) { log.debug('window-context-menu', 'search engines', e); } },
            });
        }
    }
    addTabItems(params) {
        if (!params.isTabButton)
            return;
        const windowData = this.getWindowData();
        if (!windowData)
            return;
        // Use the right-clicked tab's index; fall back to active tab
        const tabIndex = (params.rightClickedTabIndex != null && windowData.tabs.tabMap.has(params.rightClickedTabIndex))
            ? params.rightClickedTabIndex
            : windowData.tabs.activeTabIndex;
        const isPinned = windowData.tabs.pinnedTabs.has(tabIndex);
        const isMuted = (() => {
            try {
                return windowData.tabs.tabMap.get(tabIndex)?.webContents?.isAudioMuted() ?? false;
            }
            catch {
                return false;
            }
        })();
        this.sep();
        this.contextTemplate.push({
            label: i18n.t('chrome.newTab'),
            click: () => { windowData?.tabs?.openInternalPage('home'); },
        }, { type: 'separator' }, {
            label: 'Reload Tab',
            click: () => windowData.tabs.reload(tabIndex),
        }, {
            label: 'Duplicate Tab',
            click: () => windowData.tabs.duplicateTab(tabIndex),
        });
        // Split view: pair the right-clicked tab with the active one.
        if (windowData.tabs.isSplit()) {
            this.contextTemplate.push({ label: 'Close Split View', click: () => windowData.tabs.closeSplit() });
        }
        else if (tabIndex !== windowData.tabs.activeTabIndex && windowData.tabs.tabMap.size > 1) {
            this.contextTemplate.push({ label: 'Split With Active Tab', click: () => windowData.tabs.splitWithActive(tabIndex) });
        }
        // Folders: move this tab into / out of a tab folder (tab groups).
        {
            const t = windowData.tabs;
            const curFolder = t.tabFolders.get(tabIndex) || null;
            if (!t.pinnedTabs.has(tabIndex)) {
                if (curFolder) {
                    this.contextTemplate.push({ label: 'Remove from Folder', click: () => t.setTabFolder(tabIndex, null) });
                }
                else {
                    const wsFolders = t.foldersForWorkspace(t.profileId);
                    if (wsFolders.length)
                        this.contextTemplate.push({ label: 'Add to Folder', submenu: wsFolders.map(f => ({ label: f.name || 'Folder', click: () => t.setTabFolder(tabIndex, f.id) })) });
                }
            }
        }
        // Pin this site into the sidebar's Essentials grid (per profile; a
        // profile tab's essential keeps its profile).
        {
            const u = windowData.tabs.tabUrls.get(tabIndex);
            if (/^https?:/i.test(u || '')) {
                this.contextTemplate.push({
                    label: 'Add to Essentials',
                    click: () => {
                        const profiles = require('./profiles');
                        let title = u;
                        try { title = new URL(u).hostname.replace(/^www\./, ''); }
                        catch (e) { log.debug('window-context-menu', 'isMuted', e); }
                        profiles.addEssential(windowData.tabs.profileId || '1', {
                            url: u, title,
                            profile: windowData.tabs.tabContainers.get(tabIndex) || null,
                        });
                        /* Promote THIS tab into the tile rather than leaving both:
                           the strip hides a row a tile owns, so without the
                           binding you got a tile that opens a second copy and an
                           original row still sitting in the strip. */
                        try {
                            windowData.tabs.bindEssentialTab?.(
                                `${u}|${windowData.tabs.tabContainers.get(tabIndex) || ''}`, tabIndex);
                        }
                        catch (e) { log.debug('window-context-menu', 'bindEssentialTab', e); }
                        try { windowData.window.webContents.send('essentials-changed'); }
                        catch (e) { log.debug('window-context-menu', 'isMuted', e); }
                    },
                });
            }
        }
        // No profile naming prompt: Space Profiles decide which cookie jar a tab
        // uses, so per-tab containers are an implementation detail now.
        this.contextTemplate.push({
            label: isPinned ? 'Unpin Tab' : 'Pin Tab',
            click: () => windowData.tabs.pinTab(tabIndex),
        }, {
            label: isMuted ? 'Unmute Tab' : 'Mute Tab',
            click: () => windowData.tabs.muteTab(tabIndex),
        }, { type: 'separator' }, {
            label: 'Close Tab',
            click: () => windowData.tabs.askToClose(tabIndex, () => windowData.tabs.removeTab(tabIndex)),
        }, {
            label: 'Close Other Tabs',
            enabled: windowData.tabs.tabMap.size > 1,
            click: () => {
                const toClose = Array.from(windowData.tabs.tabMap.keys()).filter(i => i !== tabIndex);
                // Switch to the right-clicked tab first so focus is preserved
                windowData.tabs.showTab(tabIndex);
                toClose.forEach(i => windowData.tabs.removeTab(i));
            },
        });
        this.addRecentlyClosed(windowData);
    }
    /* "Reopen closed tab" and a "Recently closed" submenu with every closed tab
       and window (features/recently-closed.js). Shown only when there is
       something to bring back. */
    addRecentlyClosed(windowData, withSep = true) {
        const rc = require('./recently-closed');
        const tpl = rc.template(windowData, this.windowManager || windowData.tabs?.windowManager);
        const [reopen, , ...list] = tpl;
        if (!reopen.enabled && !rc.entries(windowData).length)
            return;
        if (withSep)
            this.sep();
        this.contextTemplate.push(reopen);
        if (list.length && list[0].enabled !== false)
            this.contextTemplate.push({ label: i18n.t('closed.title'), submenu: list });
    }
    addTabBarItems(params) {
        // Show when right-clicking on empty tab bar space (not on a tab button)
        if (params.isTabButton)
            return;
        if (params.targetElementId !== 'tab-bar' && params.targetAreaIsTabBar !== true)
            return;
        const windowData = this.getWindowData();
        if (!windowData)
            return;
        this.sep();
        this.contextTemplate.push({
            label: i18n.t('chrome.newTab'),
            click: () => { windowData?.tabs?.openInternalPage('home'); },
        });
        this.addRecentlyClosed(windowData, false);
    }
}

module.exports = WindowContextMenu;