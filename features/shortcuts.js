const log = require('./log');
const zoom = require('./zoom');
const { app } = require('electron');
const focusMode = require('./focus-mode');
const spaces = require('./spaces'); // for the space shortcuts
const commands = require('./commands');
const KEY_ALIASES = Object.freeze({
    Tab: ['tab'],
    ArrowLeft: ['left'],
    ArrowRight: ['right'],
    ArrowUp: ['up'],
    ArrowDown: ['down'],
    PageUp: ['pageup'],
    PageDown: ['pagedown'],
    '+': ['plus'],
    '=': ['plus'],
    '-': ['minus'],
    '_': ['minus'],
    ' ': ['space'],
    Enter: ['return', 'enter'],
    Home: ['home'],
    Delete: ['delete'],
});
const DIGIT_CODE = /^(?:Digit|Numpad)([0-9])$/;
function parseAccelerator(accelerator) {
    const parts = accelerator.toLowerCase().split('+');
    const modifiers = parts.slice(0, -1);
    return {
        key: parts[parts.length - 1],
        cmdOrCtrl: modifiers.includes('cmdorctrl'),
        ctrl: modifiers.includes('ctrl'),
        cmd: modifiers.includes('cmd'),
        shift: modifiers.includes('shift'),
        alt: modifiers.includes('alt'),
    };
}
// every key `input` could match
function inputKeys(input) {
    const key = String(input.key ?? '');
    const keys = new Set([key.toLowerCase(), ...(KEY_ALIASES[key] || [])]);
    // on AZERTY Ctrl+1 types '&', so go by the physical key
    // not with Alt, Ctrl+Alt is AltGr on Windows and types @, # etc.
    const digit = input.alt ? null : DIGIT_CODE.exec(input.code ?? '');
    if (digit)
        keys.add(digit[1]);
    return keys;
}
// modifiers have to match exactly, but Plus ignores Shift (it's Shift+= on most layouts)
// and so does Minus typed as '_'
function modifiersMatch(parsed, input) {
    const isMac = process.platform === 'darwin';
    const wantsMeta = (parsed.cmdOrCtrl && isMac) || parsed.cmd;
    const wantsCtrl = (parsed.cmdOrCtrl && !isMac) || parsed.ctrl;
    const shiftOk = parsed.shift
        ? input.shift === true
        : (input.shift === false ||
            (parsed.key === 'plus' && (input.key === '+' || input.key === '=')) ||
            (parsed.key === 'minus' && input.key === '_'));
    return ((wantsMeta ? input.meta === true : input.meta === false) &&
        (wantsCtrl ? input.control === true : input.control === false) &&
        shiftOk &&
        (parsed.alt ? input.alt === true : input.alt === false));
}
function parsedMatches(parsed, input) {
    return inputKeys(input).has(parsed.key) && modifiersMatch(parsed, input);
}
// stopping a load inside before-input-event crashes the whole browser if a new tab
// hasn't painted yet. fine one tick later
function afterKeyPress(fn) {
    setTimeout(() => {
        try { fn(); }
        catch (e) { log.warn('shortcuts', 'after key press', e); }
    }, 0);
}
class Shortcuts {
    mainWindow;
    tabs;
    windowManager;
    shortcuts; // in the order they were registered
    _shortcutsByKey; // same ones by key, so a key press doesn't have to check them all
    _nextOrder;
    constructor(mainWindow, tabs, windowManager = null) {
        this.mainWindow = mainWindow;
        this.tabs = tabs;
        this.windowManager = windowManager;
        this.shortcuts = new Map();
        this._shortcutsByKey = new Map();
        this._nextOrder = 0;
        this.setupEventListeners();
    }
    // does nothing, still called in places
    // WindowManager._routeShortcuts sends the keys of every view to handleInput
    setupEventListeners() {
        // Alt+Tab sends us the Alt keydown and the other window the keyup,
        // so on the way back it looked like a tap and opened the menu bar
        try {
            this.mainWindow?.on?.('blur', () => this.forgetAlt());
        }
        catch (e) { log.warn('shortcuts', 'watching window blur for Alt', e); }
    }
    forgetAlt() {
        this._altHeld = false;
        this._altTapValid = false;
    }
    handleInput(event, input) {
        // needs keyup too, so it has to come before the keydown check
        this._trackAltTap(input);
        if (input.type !== 'keyDown')
            return;
        // the page still has the focus while the menu bar is open, so its keys have to be handled
        // here
        if (this._routeMenuBarKey(input)) {
            event.preventDefault();
            return;
        }
        const shortcut = this.findShortcut(input);
        if (!shortcut)
            return;
        this._dismissMenusForShortcut();
        const result = shortcut.callback();
        if (result !== false)
            event.preventDefault();
    }
    // before the callback, so whatever the shortcut opens stays on top
    _dismissMenusForShortcut() {
        try {
            const windowRecord = this.getWindowRecord();
            if (windowRecord?.ctxMenuOpen)
                require('./overlay-menu').hide(windowRecord);
            // changing the focus from here doesn't blur them, so close them by hand
            if (windowRecord?.menu || windowRecord?.folderDropdown)
                require('../ipc/menu').dismissMenus(windowRecord);
            // left open it takes the next letters as access keys, "h" opened History after Ctrl+T
            if (windowRecord?.menuBarOpen && !windowRecord.window.isDestroyed())
                windowRecord.window.webContents.send('menubar-key', { action: 'hide' });
        }
        catch (e) { log.debug('shortcuts', 'handleInput overlay', e); }
    }
    // a tap = Alt down and up with nothing else in between, so not Alt+D or Alt+Left
    _trackAltTap(input) {
        if (process.platform !== 'win32')
            return; // the native menu bar handles Alt there
        const isAlt = input.key === 'Alt';
        if (input.type === 'keyDown') {
            if (isAlt && !input.control && !input.meta && !input.shift) {
                // always start fresh on keydown, or it can get stuck and need two presses
                if (!this._altHeld) {
                    this._altHeld = true;
                    this._altTapValid = true;
                }
            }
            else if (this._altHeld) {
                this._altTapValid = false; // it's a combo
            }
        }
        else if (input.type === 'keyUp' && isAlt) {
            const wasTap = this._altHeld && this._altTapValid;
            this._altHeld = false;
            this._altTapValid = false;
            if (wasTap) {
                try { require('./menu-bar').toggle(this.getWindowRecord()); }
                catch (e) { log.debug('shortcuts', 'alt tap', e); }
            }
        }
    }
    // true if the menu bar used the key
    _routeMenuBarKey(input) {
        if (process.platform !== 'win32')
            return false;
        const windowRecord = this.getWindowRecord();
        // an open dropdown has the focus and handles its own keys
        if (!windowRecord || !windowRecord.menuBarOpen || windowRecord.ctxMenuOpen || input.control || input.meta || input.alt)
            return false;
        const send = (msg) => {
            try { if (!windowRecord.window.isDestroyed()) windowRecord.window.webContents.send('menubar-key', msg); }
            catch (e) { log.debug('shortcuts', 'menubar-key', e); }
        };
        const k = input.key;
        if (k === 'Escape') { send({ action: 'hide' }); return true; }
        if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter') {
            send({ action: k });
            return true;
        }
        if (k && k.length === 1) {
            const idx = require('./menu-bar').indexForKey(k.toLowerCase());
            if (idx >= 0) { send({ action: 'open', index: idx }); return true; }
        }
        return false;
    }
    reloadShortcuts() {
        this.shortcuts.clear();
        this._shortcutsByKey.clear();
        this._nextOrder = 0;
        this.registerAllShortcuts();
    }
    registerAllShortcuts() {
        // first match wins, same order as commands.js
        const handlers = this.commandHandlers();
        for (const { accelerator, command } of commands.bindingsFor()) {
            const run = handlers[command];
            if (run)
                this.registerShortcut(accelerator, run);
            else
                log.warn('shortcuts', 'no handler for command', command);
        }
    }
    activeTab() {
        return this.tabs.tab(this.tabs.activeTabIndex)?.view ?? null;
    }
    getWindowRecord() {
        return this.windowManager
            ? this.windowManager.getWindowByWebContents(this.mainWindow.webContents)
            : null;
    }
    // in its own tab, or switches to one that's already open in this space
    openPage(type, section = null) {
        const tabs = this.tabs;
        try {
            const open = this._orderedTabIndexes().find(i => tabs.tab(i)?.view?.pageType === type);
            if (open != null) {
                tabs.showTab(open);
                if (section) // settings.js follows the address
                    tabs.tab(open).view.webContents.executeJavaScript(`location.hash = ${JSON.stringify(section)}`)
                        .catch((e) => log.warn('shortcuts', 'open page section', e));
                return;
            }
        }
        catch (e) { log.debug('shortcuts', 'find open page', e); }
        tabs.openInternalPage(type, section);
    }
    // on tab `index` or the active one, false if there's no such command
    run(id, index) {
        const handler = this.commandHandlers()[id];
        if (!handler) {
            log.warn('shortcuts', 'no handler for command', id);
            return false;
        }
        try { handler(index); }
        catch (e) { log.error('shortcuts', 'command ' + id, e); return false; }
        return true;
    }
    reopenClosedTab() {
        // also restores its history, place and folder
        this.tabs.reopenClosedTab();
    }
    tabCommandHandlers() {
        // a menu names the tab, a key press means the active one
        const at = (index) => index ?? this.tabs.activeTabIndex;
        // Ctrl+W, and Ctrl+F4 except on macOS
        const closeTab = (index) => {
            const currentTabIndex = at(index);
            // a pinned tab closes its page but keeps its place
            if (this.tabs.tab(currentTabIndex)?.pinned) {
                this.tabs.closePinnedPage(currentTabIndex);
                return;
            }
            // background tab, so nothing to switch to
            if (currentTabIndex !== this.tabs.activeTabIndex) {
                this.tabs.askToClose(currentTabIndex, () => this.tabs.removeTab(currentTabIndex));
                return;
            }
            // the page can ask "Leave site?"
            this.tabs.askToClose(currentTabIndex, () => {
            // let Tabs pick the next one, same as the close button
            this.tabs.removeTabWithTargetFocus(currentTabIndex, null);
            setTimeout(() => {
                if (!this.mainWindow.isDestroyed() && this.mainWindow.isVisible()) {
                    this.mainWindow.focus();
                    this.mainWindow.show();
                    const activeTab = this.tabs.tab(this.tabs.activeTabIndex)?.view;
                    if (activeTab?.webContents)
                        activeTab.webContents.focus();
                    else // nothing left in the space, so the chrome gets the keyboard
                        this.mainWindow.webContents.focus();
                }
            }, 10);
            });
        };
        // 1-8 by position, 9 is always the last tab
        const selectTab = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8]
            .map(n => [`selectTab${n}`, () => this.switchToTabByNumber(n)]));
        // Ctrl+Alt+1-9 and Ctrl+Alt+Up/Down
        const selectSpace = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9]
            .map(n => [`selectSpace${n}`, () => this.switchToSpaceByNumber(n)]));
        return {
            newTab: () => {
                try { this.tabs?.openInternalPage?.('home'); }
                catch (e) { log.debug('shortcuts', 'registerTabShortcuts', e); }
            },
            newPrivateTab: () => {
                this.tabs.openNewTabPage(true);
            },
            // the same site with its own logins, or a blank tab if this isn't a web page
            openIsolatedInstance: () => {
                const url = this.tabs.tab(this.tabs.activeTabIndex)?.url;
                const httpUrl = (typeof url === 'string' && /^https?:/i.test(url)) ? url : null;
                this.tabs.openIsolatedInstance(httpUrl);
            },
            newWindow: () => {
                if (this.windowManager)
                    this.windowManager.createWindow();
            },
            newPrivateWindow: () => {
                if (this.windowManager)
                    this.windowManager.createWindow(800, 600, { private: true });
            },
            closeTab,
            // not pinned tabs or Essentials
            closeOtherTabs: (index) => {
                const tabs = this.tabs, keep = at(index);
                const others = tabs.otherTabs(keep);
                // go here first, or closing them switches to one that's about to close
                if (others.includes(tabs.activeTabIndex))
                    tabs.showTab(keep);
                for (const i of others)
                    tabs.askToClose(i, () => tabs.removeTab(i));
            },
            home: () => {
                try { this.tabs?.openInternalPage?.('home'); }
                catch (e) { log.debug('shortcuts', 'home', e); }
            },
            reopenClosedTab: () => {
                this.reopenClosedTab();
            },
            // opens in the background
            duplicateTab: (index) => {
                // right after this tab, with its history
                if (this.tabs.duplicateTab?.(at(index)) != null)
                    return;
                const url = this.tabs.tab(at(index))?.url;
                if (url && url !== 'newtab' && !require('../app-paths').isAppFileUrl(url)) {
                    let title = url;
                    try {
                        title = new URL(url).hostname;
                    }
                    catch (e) { log.debug('shortcuts', 'openPrivateWindow', e); }
                    this.tabs.createLazyTab(url, title, false, false, true, true);
                }
            },
            nextTab: () => this.switchToNextTab(),
            previousTab: () => this.switchToPreviousTab(),
            ...selectTab,
            selectLastTab: () => {
                const tabIndexes = this._orderedTabIndexes();
                if (tabIndexes.length > 0)
                    this.tabs.showTab(tabIndexes[tabIndexes.length - 1]);
            },
            ...selectSpace,
            previousSpace: () => this.switchSpaceBy(-1),
            nextSpace: () => this.switchSpaceBy(1),
            tabSearch: () => {
                try { this.tabs.openTabSearch(); }
                catch (e) { log.debug('shortcuts', 'tab search', e); }
            },
            spaceSwitcher: () => {
                try { this.mainWindow.webContents.send('open-space-switcher'); }
                catch (e) { log.debug('shortcuts', 'space switcher', e); }
            },
            clearBrowsingData: () => {
                this.openPage('settings', 'privacy');
            },
            // with the last tab you were on
            toggleSplit: () => {
                this.tabs.toggleSplit();
            },
            togglePin: (index) => {
                this.tabs.pinTab(at(index));
            },
            toggleMute: (index) => {
                this.tabs.muteTab(at(index));
            },
        };
    }
    navigationCommandHandlers() {
        // not Ctrl+Left/Right, text fields use that to move by word
        return {
            back: (index = this.tabs.activeTabIndex) => {
                this.tabs.goBack(index);
            },
            forward: (index = this.tabs.activeTabIndex) => {
                this.tabs.goForward(index);
            },
            reload: (index = this.tabs.activeTabIndex) => {
                afterKeyPress(() => this.tabs.reload(index));
            },
            hardReload: (index = this.tabs.activeTabIndex) => {
                afterKeyPress(() => this.tabs.reload(index, { ignoreCache: true }));
            },
            // only while loading, otherwise Esc goes to the page
            stop: () => this.stopOrLeaveFullScreen(),
        };
    }
    stopOrLeaveFullScreen() {
        // Esc answers the dialog
        if (this.getWindowRecord?.()?.pageDialogShown != null)
            return false;
        // some pages keep Esc to themselves (YouTube does), so leave full screen from here
        if (this.tabs?.isHtmlFullScreen) {
            const wc = this.activeTab()?.webContents;
            const tabs = this.tabs;
            // the page never got to full screen, so only the window has to leave it
            const force = () => {
                if (!tabs.isHtmlFullScreen || this.mainWindow.isDestroyed())
                    return;
                const ownWindowFs = tabs.htmlFullScreenRequested;
                tabs.isHtmlFullScreen = false;
                if (ownWindowFs && this.mainWindow.isFullScreen())
                    this.mainWindow.setFullScreen(false);
                else
                    tabs.resizeAllTabs();
            };
            if (wc && !wc.isDestroyed()) {
                wc.executeJavaScript('(() => { const f = !!document.fullscreenElement; if (f) document.exitFullscreen().catch(() => {}); return f; })()', true)
                    .then(had => { if (!had) force(); })
                    .catch(e => { log.debug('shortcuts', 'leaving page full screen', e); force(); });
            }
            else
                force();
            return false;
        }
        const wc = this.activeTab()?.webContents;
        if (wc?.isLoading()) {
            afterKeyPress(() => { if (!wc.isDestroyed()) wc.stop(); });
            return; // handled, don't pass it on
        }
        return false; // let the page have it
    }
    addressBarCommandHandlers() {
        const focusChrome = () => {
            try { this.mainWindow.webContents.focus(); }
            catch (e) { log.debug('shortcuts', 'focus chrome', e); }
        };
        // focus the field before the chrome. if the chrome gets the focus with no field active
        // it hands it straight back to the page and you'd be typing there
        const inBar = (js, what) => this.mainWindow.webContents.executeJavaScript(js)
            .catch((e) => log.debug('shortcuts', what, e))
            .finally(focusChrome);
        const focusBar = () => inBar('try { const el = document.getElementById("searchBar"); if (el) { el.focus(); el.select(); } } catch {}', 'focus bar');
        return {
            focusAddressBar: focusBar,
            // the leading ? forces a search, even if it looks like an address
            searchInAddressBar: () => inBar('try { const el = document.getElementById("searchBar"); if (el) { el.focus(); el.value = "?"; el.setSelectionRange(1, 1); el.dispatchEvent(new Event("input", { bubbles: true })); } } catch {}', 'search in bar'),
            // page -> address bar -> tab list, Shift+F6 goes back
            // skips the tab list if it's hidden
            cycleFocus: () => this._cycleFocus(1),
            cycleFocusBack: () => this._cycleFocus(-1),
        };
    }
    _cycleFocus(dir) {
        const chrome = this.mainWindow.webContents;
        const focusPage = () => {
            try { this.activeTab()?.webContents.focus(); }
            catch (e) { log.debug('shortcuts', 'cycle: page', e); }
        };
        const focusBar = () => chrome.executeJavaScript('(() => { const el = document.getElementById("searchBar"); if (el) { el.focus(); el.select(); } })()')
            .catch((e) => log.debug('shortcuts', 'cycle: bar', e))
            .finally(() => { try { chrome.focus(); } catch (e) { log.debug('shortcuts', 'cycle: chrome', e); } });
        // resolves to false if the tab list isn't on screen
        const focusTabs = () => chrome.executeJavaScript(`(() => {
                const row = document.querySelector('#tab-bar .tab-button.active') || document.querySelector('#tab-bar .tab-button');
                if (!row) return false;
                const r = row.getBoundingClientRect();
                if (!r.width || !r.height || r.right <= 0 || getComputedStyle(row).visibility === 'hidden') return false;
                row.focus();
                return document.activeElement === row;
            })()`)
            .then((ok) => { if (ok) { try { chrome.focus(); } catch (e) { log.debug('shortcuts', 'cycle: chrome', e); } } return !!ok; })
            .catch((e) => { log.debug('shortcuts', 'cycle: tabs', e); return false; });
        let chromeFocused = false;
        try { chromeFocused = chrome.isFocused(); }
        catch (e) { log.debug('shortcuts', 'cycle: focused', e); }
        if (!chromeFocused) {
            if (dir > 0)
                focusBar();
            else
                focusTabs().then((ok) => { if (!ok) focusBar(); });
            return;
        }
        chrome.executeJavaScript('!!document.activeElement?.closest?.("#tab-bar")')
            .catch((e) => { log.debug('shortcuts', 'cycle: where', e); return false; })
            .then((inTabs) => {
                if (inTabs)
                    return dir > 0 ? focusPage() : focusBar();
                if (dir > 0)
                    return focusTabs().then((ok) => { if (!ok) focusPage(); });
                return focusPage();
            });
    }
    pageCommandHandlers() {
        const viewOf = (index) => (index === undefined ? this.activeTab() : this.tabs.tab(index)?.view);
        return {
            find: (index) => {
                const tab = viewOf(index);
                if (tab && this.tabs.findDialog) {
                    this.tabs.findDialog.show(tab);
                }
            },
            // does nothing until you've searched for something
            findNext: () => this.tabs.findDialog?.handleNext(),
            findPrevious: () => this.tabs.findDialog?.handlePrevious(),
            // the renderer owns the panel
            downloads: () => {
                try { this.mainWindow.webContents.send('downloads:shortcut-open'); }
                catch (e) { log.debug('shortcuts', 'downloads:shortcut-open', e); }
            },
            print: (index) => {
                viewOf(index)?.webContents.print();
            },
            viewSource: (index) => {
                this.tabs.openSource(viewOf(index));
            },
            savePage: (index) => {
                const tab = viewOf(index);
                if (tab)
                    require('./download-manager').savePage(this.mainWindow, tab.webContents);
            },
            // no undo/redo here, text fields do that themselves and binding it broke undo in popups
            zoomIn: () => this.zoomIn(),
            zoomOut: () => this.zoomOut(),
            zoomReset: () => this.resetZoom(),
        };
    }
    browserCommandHandlers() {
        const toggleReader = (index) => {
            if (this.tabs)
                this.tabs.toggleReader(index ?? this.tabs.activeTabIndex);
        };
        return {
            settings: () => {
                this.openPage('settings');
            },
            passwords: () => this.openPage('settings', 'passwords'),
            extensions: () => this.openPage('settings', 'extensions'),
            // no key of its own
            shortcutSheet: () => this.openPage('settings', 'shortcuts'),
            history: () => {
                this.openPage('history');
            },
            bookmarksPage: () => {
                this.openPage('bookmarks');
            },
            bookmarkPage: () => {
                this.mainWindow.webContents.send('bookmark-add-from-bar');
            },
            // this space's web tabs, into a new folder
            bookmarkAllTabs: () => {
                this.tabs?.bookmarkAllTabs?.().catch?.((e) => log.warn('shortcuts', 'bookmark all tabs', e));
            },
            toggleBookmarkBar: () => {
                this.mainWindow.webContents.send('toggle-bookmark-bar');
            },
            // hides the sidebar, per window
            toggleCompact: () => {
                if (!this.tabs)
                    return;
                // same path as the button, so a sidebar that's peeking gets closed too
                try { this.tabs.toggleCompact(); }
                catch (e) { log.debug('shortcuts', 'registerBrowserShortcuts', e); }
            },
            toggleTabBarSide: () => {
                const p = this.tabs?.persistence;
                if (!p || !this.windowManager)
                    return;
                const next = (p.get('tabBarSide') ?? 'side') === 'top' ? 'side' : 'top';
                this.windowManager.setTabBarSide(next);
            },
            toggleFocusMode: () => {
                const windowRecord = this.getWindowRecord();
                if (windowRecord)
                    focusMode.toggle(windowRecord);
            },
            toggleReader,
            pictureInPicture: () => {
                if (this.tabs)
                    this.tabs.togglePictureInPicture(this.tabs.activeTabIndex);
            },
        };
    }
    windowCommandHandlers() {
        return {
            // Windows only, the native menu bar handles F10 elsewhere
            menuBar: () => {
                try { require('./menu-bar').toggle(this.getWindowRecord()); }
                catch (e) { log.debug('shortcuts', 'F10 menu bar', e); }
            },
            appMenu: () => {
                try {
                    this.mainWindow.webContents.focus();
                    this.mainWindow.webContents.executeJavaScript('document.getElementById("menu-btn")?.click()')
                        .catch((e) => log.debug('shortcuts', 'app menu', e));
                }
                catch (e) { log.debug('shortcuts', 'app menu', e); }
            },
            minimize: () => {
                if (!this.mainWindow.isDestroyed())
                    this.mainWindow.minimize();
            },
            fullScreen: () => this.toggleFullScreen(),
            closeWindow: () => {
                if (this.tabs)
                    this.tabs.allowClose = true;
                if (!this.mainWindow.isDestroyed())
                    this.mainWindow.close();
            },
        };
    }
    developerCommandHandlers() {
        // our own pages only get devtools with --dev
        const devtoolsAllowed = (wc) => {
            if (process.argv.includes('--dev'))
                return true;
            try {
                return /^https?:/i.test(wc.getURL() || '');
            }
            catch {
                return false;
            }
        };
        return {
            // can't open the Console panel directly, there's no API for it
            devTools: () => {
                const tab = this.activeTab();
                if (tab && devtoolsAllowed(tab.webContents))
                    tab.webContents.toggleDevTools();
            },
            // for debugging our own UI
            chromeDevTools: () => {
                if (process.argv.includes('--dev'))
                    this.mainWindow.webContents.toggleDevTools();
            },
            saveSession: () => {
                try { require('./tab-shelf').saveSpace(this.getWindowRecord()); }
                catch (e) { log.error('shortcuts', 'save session', e); }
            },
            installApp: () => {
                const windowRecord = this.getWindowRecord();
                try { require('./site-apps').installFromTab(windowRecord, windowRecord?.tabs?.activeTabIndex); }
                catch (e) { log.error('shortcuts', 'install app', e); }
            },
            taskManager: () => {
                try { require('./task-manager').open(); }
                catch (e) { log.error('shortcuts', 'task manager', e); }
            },
        };
    }
    applicationCommandHandlers() {
        const allowEveryWindowToClose = () => {
            this.windowManager.getAllWindows().forEach(windowRecord => {
                if (windowRecord.tabs)
                    windowRecord.tabs.allowClose = true;
            });
        };
        return {
            quit: () => {
                if (this.windowManager)
                    allowEveryWindowToClose();
                app.quit();
            },
            // the app keeps running
            closeAllWindows: () => {
                if (this.windowManager) {
                    allowEveryWindowToClose();
                    this.windowManager.closeAllWindows();
                }
            },
        };
    }
    commandHandlers() {
        return {
            ...this.tabCommandHandlers(),
            ...this.navigationCommandHandlers(),
            ...this.addressBarCommandHandlers(),
            ...this.pageCommandHandlers(),
            ...this.browserCommandHandlers(),
            ...this.windowCommandHandlers(),
            ...this.developerCommandHandlers(),
            ...this.applicationCommandHandlers(),
        };
    }
    // return false to let the page have the key too
    registerShortcut(accelerator, callback) {
        if (!this.shortcuts.has(accelerator)) {
            const parsed = parseAccelerator(accelerator);
            const bucket = this._shortcutsByKey.get(parsed.key) ?? [];
            bucket.push({ accelerator, parsed, order: this._nextOrder++ });
            this._shortcutsByKey.set(parsed.key, bucket);
        }
        this.shortcuts.set(accelerator, callback);
    }
    matchesAccelerator(input, accelerator) {
        return parsedMatches(parseAccelerator(accelerator), input);
    }
    // null if nothing matches
    findShortcut(input) {
        let best = null;
        for (const key of inputKeys(input)) {
            for (const entry of this._shortcutsByKey.get(key) ?? []) {
                if (best && entry.order > best.order)
                    break;
                if (modifiersMatch(entry.parsed, input)) {
                    best = entry;
                    break;
                }
            }
        }
        return best ? { accelerator: best.accelerator, callback: this.shortcuts.get(best.accelerator) } : null;
    }
    switchToNextTab() {
        const indexes = this._orderedTabIndexes();
        const current = indexes.indexOf(this.tabs.activeTabIndex);
        if (current !== -1)
            this.tabs.showTab(indexes[(current + 1) % indexes.length]);
    }
    switchToPreviousTab() {
        const indexes = this._orderedTabIndexes();
        const current = indexes.indexOf(this.tabs.activeTabIndex);
        if (current !== -1)
            this.tabs.showTab(indexes[(current - 1 + indexes.length) % indexes.length]);
    }
    switchToTabByNumber(number) {
        const indexes = this._orderedTabIndexes();
        if (number >= 1 && number <= indexes.length)
            this.tabs.showTab(indexes[number - 1]);
    }
    switchToSpaceByNumber(number) {
        try {
            const list = spaces.list();
            const target = list[number - 1];
            if (target)
                this.mainWindow.webContents.send('switch-to-workspace', target.id);
        }
        catch (e) { log.debug('shortcuts', 'switchToSpaceByNumber', e); }
    }
    switchSpaceBy(step) {
        try {
            const list = spaces.list();
            if (list.length < 2)
                return;
            const cur = String(this.tabs?.spaceId ?? '1');
            const i = list.findIndex(p => String(p.id) === cur);
            const next = list[((i < 0 ? 0 : i) + step + list.length) % list.length];
            if (next)
                this.mainWindow.webContents.send('switch-to-workspace', next.id);
        }
        catch (e) { log.debug('shortcuts', 'switchSpaceBy', e); }
    }
    _orderedTabIndexes() {
        // only this space's tabs, the window keeps the other spaces' tabs around too
        const inWs = this.tabs.tabsInSpace(this.tabs.spaceId);
        // in the order they're drawn, pinned tabs and folders come first
        // ones the renderer hasn't reported yet go last
        const visual = this.tabs.visualOrder;
        if (!Array.isArray(visual) || !visual.length)
            return inWs;
        const live = new Set(inWs);
        const drawn = visual.filter(i => live.has(i));
        const seen = new Set(drawn);
        return [...drawn, ...inWs.filter(i => !seen.has(i))];
    }
    _setZoom(level) {
        const tab = this.activeTab();
        if (!tab)
            return;
        // 25% to 500%
        const lo = zoom.stepLevel(-100, 'out'), hi = zoom.stepLevel(100, 'in');
        const clamped = Math.max(lo, Math.min(hi, level));
        tab.webContents.setZoomLevel(clamped);
        const idx = this.tabs?.activeTabIndex;
        const url = this.tabs?.tab(idx)?.url || '';
        zoom.remember(url, clamped, !this.tabs?.tab(idx)?.private && !this.tabs?.isPrivateWindow);
    }
    zoomIn() {
        const tab = this.activeTab();
        if (tab)
            this._setZoom(zoom.stepLevel(tab.webContents.getZoomLevel(), 'in'));
    }
    zoomOut() {
        const tab = this.activeTab();
        if (tab)
            this._setZoom(zoom.stepLevel(tab.webContents.getZoomLevel(), 'out'));
    }
    resetZoom() {
        this._setZoom(0);
    }
    // the sidebar and toolbar hide too
    // leave-full-screen in tabs.js brings them back
    toggleFullScreen() {
        const on = !this.mainWindow.isFullScreen();
        if (this.tabs)
            this.tabs.pageFullScreen = on;
        this.mainWindow.setFullScreen(on);
        try { this.tabs?.resizeAllTabs(); }
        catch (e) { log.warn('shortcuts', 'full screen relayout', e); }
    }
    unregisterAllShortcuts() {
        this.shortcuts.clear();
        this._shortcutsByKey.clear();
    }
    isShortcutRegistered(accelerator) {
        return this.shortcuts.has(accelerator);
    }
    getRegisteredShortcuts() {
        return Array.from(this.shortcuts.keys());
    }
}

Shortcuts.parseAccelerator = parseAccelerator;
Shortcuts.afterKeyPress = afterKeyPress;
// id of a Settings page that's recording a key, 0 = none
Shortcuts.recordingFrom = 0;
module.exports = Shortcuts;