const log = require('./log');
const zoom = require('./zoom');
const { app } = require('electron');
const focusMode = require('./focus-mode');
const spaces = require('./spaces'); // spaces, for P2-6 space-switch shortcuts
const commands = require('./commands');
// ── Accelerator parsing and matching ─────────────────────────────────────────
// An accelerator is parsed ONCE, when it is registered, and filed under its
// key; a keystroke then checks only the few accelerators filed under the keys
// it can stand for, in registration order (the first match wins).
//
// The keys an input can stand for, by its exact `input.key` (named keys and
// the characters that stand in for Plus/Minus/Space).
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
/** @returns {{ key: string, cmdOrCtrl: boolean, ctrl: boolean, cmd: boolean, shift: boolean, alt: boolean }} */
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
/** Every accelerator key `input` can match. */
function inputKeys(input) {
    const key = String(input.key ?? '');
    const keys = new Set([key.toLowerCase(), ...(KEY_ALIASES[key] || [])]);
    // A layout whose digit row needs Shift (AZERTY: Ctrl+1 produces '&')
    // still means Ctrl+1 — match the physical key. Never with Alt held:
    // Ctrl+Alt is AltGr on Windows, and AltGr+digit types '@', '#', '|'…
    const digit = input.alt ? null : DIGIT_CODE.exec(input.code ?? '');
    if (digit)
        keys.add(digit[1]);
    return keys;
}
// CmdOrCtrl → Cmd on macOS, Ctrl on Windows/Linux; Ctrl / Cmd are explicit.
// Every modifier must match exactly, except that Plus ignores Shift (it is
// Shift+= on most layouts) and so does Minus typed as '_'.
function modifiersMatch(parsed, input) {
    const mac = process.platform === 'darwin';
    const wantsMeta = (parsed.cmdOrCtrl && mac) || parsed.cmd;
    const wantsCtrl = (parsed.cmdOrCtrl && !mac) || parsed.ctrl;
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
/* Run `fn` once the key press in hand is over. Cancelling a load from INSIDE
   'before-input-event' (stop, or a reload replacing it) while a new tab has
   shown nothing yet takes the whole browser down: an access violation in
   the engine, with no dialog and no crash report. One turn later it is safe. */
function afterKeyPress(fn) {
    setTimeout(() => {
        try { fn(); }
        catch (e) { log.warn('shortcuts', 'after key press', e); }
    }, 0);
}
class Shortcuts {
    mainWindow; // BrowserWindow this shortcut set is bound to
    tabManager; // Tabs instance for that window
    windowManager; // WindowManager — for new-window shortcuts
    shortcuts; // accelerator → callback, in registration order
    _byKey; // parsed accelerators filed by key (see registerShortcut)
    _nextOrder;
    constructor(mainWindow, tabManager, windowManager = null) {
        this.mainWindow = mainWindow;
        this.tabManager = tabManager;
        this.windowManager = windowManager;
        this.shortcuts = new Map();
        this._byKey = new Map();
        this._nextOrder = 0;
        this.setupEventListeners();
    }
    // Keyboard shortcuts are delivered by a SINGLE app-level route, installed
    // once in WindowManager (see WindowManager._routeShortcuts): every
    // webContents — the chrome, each tab, and every overlay (hamburger menu,
    // omnibox, panels, prompts) — forwards `before-input-event` to its window's
    // Shortcuts.handleInput. A key event only ever reaches the ONE webContents
    // that holds keyboard focus, so routing them ALL through one place is what
    // makes a shortcut fire regardless of which surface is focused.
    //
    // This used to be wired per-webContents from here, and only the chrome and
    // the tabs got a listener — which is exactly why a shortcut like Ctrl+H or
    // Ctrl+, worked only while a TAB held focus: open the hamburger menu or click
    // into the address bar and the focused overlay, having no listener, swallowed
    // the key. These methods are kept as no-ops for their existing call sites.
    setupEventListeners() {
        /* Alt held as the window loses focus is forgotten: Alt+Tab sends the
           Alt keyDown here and its keyUp to the window switched to, so the
           Alt keyUp on the way BACK read as a bare tap and opened the menu bar
           (the native build's menubar forget_alt). */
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
        // A bare Alt tap toggles the in-chrome menu bar (Windows only — mac has
        // the system bar, Linux the native framed bar). Tracked across the whole
        // keystroke, so it must run for keyUp too, before the keyDown-only gate.
        this._trackAltTap(input);
        if (input.type !== 'keyDown')
            return;
        // While the in-chrome menu bar is open it owns the keyboard: drive its
        // mnemonics and arrows from HERE, before the shortcut table, because this
        // handler sees every keystroke (via the central before-input-event route)
        // no matter which surface holds OS focus — the bar opens over a page whose
        // native view keeps focus, so a renderer-side key listener would never
        // receive the letter. preventDefault keeps the key off the page.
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
    // A shortcut firing while the context menu is up dismisses it first — it
    // should go away when another shortcut takes over, not sit on top of the
    // state the shortcut just changed. The menu took keyboard focus, so this
    // keystroke arrived through IT; done before the callback so what the
    // shortcut opens wins.
    _dismissMenusForShortcut() {
        try {
            const windowRecord = this.getWindowRecord();
            if (windowRecord?.ctxMenuOpen)
                require('./overlay-menu').hide(windowRecord);
            // Same for the app menu and a bookmark folder: Ctrl+L
            // moved focus to the address bar but left the menu open,
            // because a focus change made from main doesn't blur it.
            if (windowRecord?.menu || windowRecord?.folderDropdown)
                require('../ipc/menu').dismissMenus(windowRecord);
            // The Alt bar too: left up after Ctrl+T it took the next letters
            // as access keys ("h" opened History) instead of letting you type.
            if (windowRecord?.menuBarOpen && !windowRecord.window.isDestroyed())
                windowRecord.window.webContents.send('menubar-key', { action: 'hide' });
        }
        catch (e) { log.debug('shortcuts', 'handleInput overlay', e); }
    }
    // A "tap" is Alt pressed and released with nothing in between — no other key,
    // and no other modifier held with it. Chords like Alt+D or Alt+Left must not
    // toggle the bar, so any non-Alt keyDown while Alt is down invalidates the tap.
    _trackAltTap(input) {
        if (process.platform !== 'win32')
            return; // native menu bar owns Alt on mac/Linux
        const isAlt = input.key === 'Alt';
        if (input.type === 'keyDown') {
            if (isAlt && !input.control && !input.meta && !input.shift) {
                // The START of an Alt press (ignore auto-repeat while held) arms a
                // fresh tap — unconditionally, so a prior keystroke can't leave it
                // stuck disarmed (the bug that made Alt need a second press).
                if (!this._altHeld) {
                    this._altHeld = true;
                    this._altTapValid = true;
                }
            }
            else if (this._altHeld) {
                this._altTapValid = false; // another key while Alt is held → a chord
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
    // Forward a keystroke to the open in-chrome menu bar. Returns true if it was
    // consumed (the caller then preventDefaults it). Only active on Windows and
    // only while the bar reports itself open (ipc/menu.js → windowRecord.menuBarOpen).
    _routeMenuBarKey(input) {
        if (process.platform !== 'win32')
            return false;
        const windowRecord = this.getWindowRecord();
        // Only while the bar is open AND no dropdown is showing. Once a dropdown is
        // up the overlay itself holds focus and owns the keyboard (its own access
        // keys drive the submenu chain), so main must not also grab the keys.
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
    /** Rebind after your own keys change (Settings › Shortcuts). */
    reloadShortcuts() {
        this.shortcuts.clear();
        this._byKey.clear();
        this._nextOrder = 0;
        this.registerAllShortcuts();
    }
    registerAllShortcuts() {
        // One row per key in features/commands.js, bound in table order (the
        // first match wins) to the handler for its command.
        const handlers = this.commandHandlers();
        for (const { accelerator, command } of commands.bindingsFor()) {
            const run = handlers[command];
            if (run)
                this.registerShortcut(accelerator, run);
            else
                log.warn('shortcuts', 'no handler for command', command);
        }
    }
    // ── Helpers ────────────────────────────────────────────────────────────────
    activeTab() {
        return this.tabManager.tab(this.tabManager.activeTabIndex)?.view ?? null;
    }
    getWindowRecord() {
        return this.windowManager
            ? this.windowManager.getWindowByWebContents(this.mainWindow.webContents)
            : null;
    }
    /** Settings, History or Bookmarks (a `section` of Settings, if given) in a
     *  tab of its own — a destination, not a navigation of whatever you were
     *  reading. One open already in this space is brought forward, not doubled. */
    openPage(type, section = null) {
        const tm = this.tabManager;
        try {
            const open = this._orderedTabIndexes().find(i => tm.tab(i)?.view?.pageType === type);
            if (open != null) {
                tm.showTab(open);
                if (section) // the page follows its address (Settings/settings.js)
                    tm.tab(open).view.webContents.executeJavaScript(`location.hash = ${JSON.stringify(section)}`)
                        .catch((e) => log.warn('shortcuts', 'open page section', e));
                return;
            }
        }
        catch (e) { log.debug('shortcuts', 'find open page', e); }
        tm.openInternalPage(type, section);
    }
    /** Run a command by name, as its key would (features/commands.js `run`), on
     *  tab `index` or the active one. False when there is no such command here. */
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
        // One implementation (features/tabs/organize.js): history, place and
        // folder come back with the tab.
        this.tabManager.reopenClosedTab();
    }
    // ── Tab commands ───────────────────────────────────────────────────────────
    tabCommandHandlers() {
        // The tab a command is for: the one named (a menu on that tab), else the
        // active one (a key press).
        const at = (index) => index ?? this.tabManager.activeTabIndex;
        // Close tab (Ctrl+W, and Ctrl+F4 off macOS).
        const closeTab = (index) => {
            const currentTabIndex = at(index);
            // A pinned tab closes its page and keeps its place, as its × does.
            if (this.tabManager.tab(currentTabIndex)?.pinned) {
                this.tabManager.closePinnedPage(currentTabIndex);
                return;
            }
            // A tab you aren't on just goes: nothing to switch or refocus.
            if (currentTabIndex !== this.tabManager.activeTabIndex) {
                this.tabManager.askToClose(currentTabIndex, () => this.tabManager.removeTab(currentTabIndex));
                return;
            }
            // The page may ask "Leave site?" first (askToClose).
            this.tabManager.askToClose(currentTabIndex, () => {
            // Let the tab manager pick the next tab (visually-adjacent, via
            // tabOrder) — same logic the close button uses, so they're consistent.
            this.tabManager.removeTabWithTargetFocus(currentTabIndex, null);
            setTimeout(() => {
                if (!this.mainWindow.isDestroyed() && this.mainWindow.isVisible()) {
                    this.mainWindow.focus();
                    this.mainWindow.show();
                    const activeTab = this.tabManager.tab(this.tabManager.activeTabIndex)?.view;
                    if (activeTab?.webContents)
                        activeTab.webContents.focus();
                    else // the space is empty: the chrome keeps the keyboard
                        this.mainWindow.webContents.focus();
                }
            }, 10);
            });
        };
        // Switch to tab 1-8 by position; 9 always goes to the last tab (Chrome convention)
        const selectTab = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8]
            .map(n => [`selectTab${n}`, () => this.switchToTabByNumber(n)]));
        // Switch SPACE by number / step (P2-6). Ctrl+Alt+1…9 jumps to the Nth
        // space in the foot order; Ctrl+Alt+↑/↓ steps through them. Distinct from
        // Ctrl+1…9 (tabs) by the Alt modifier. Main asks the renderer to switch,
        // the same path the "last tab closed" auto-switch uses.
        const selectSpace = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9]
            .map(n => [`selectSpace${n}`, () => this.switchToSpaceByNumber(n)]));
        return {
            // New tab — opens the new-tab page (P2 pivot: replaces the Palette).
            newTab: () => {
                try { this.tabManager?.openInternalPage?.('home'); }
                catch (e) { log.debug('shortcuts', 'registerTabShortcuts', e); }
            },
            // New private tab — fully isolated session, wiped when the tab closes.
            // It opens on the (private, history-free) new-tab page, like Ctrl+T.
            newPrivateTab: () => {
                this.tabManager.openNewTabPage(true);
            },
            // Open the current site in a fresh isolated (persistent) session — the
            // quick, keyboard path to the "Open Isolated Instance" action. Blank tab
            // if the current one isn't a real page.
            openIsolatedInstance: () => {
                const url = this.tabManager.tab(this.tabManager.activeTabIndex)?.url;
                const httpUrl = (typeof url === 'string' && /^https?:/i.test(url)) ? url : null;
                this.tabManager.openIsolatedInstance(httpUrl);
            },
            newWindow: () => {
                if (this.windowManager)
                    this.windowManager.createWindow();
            },
            // New private window — Cmd/Ctrl+Shift+N (Chrome) and Cmd/Ctrl+Shift+P
            // both open one. Every tab inside is private, each with its
            // own isolated session (see Features/private-session.js).
            newPrivateWindow: () => {
                if (this.windowManager)
                    this.windowManager.createWindow(800, 600, { private: true });
            },
            closeTab,
            // This space's other tabs, but no pinned tab or Essential.
            closeOtherTabs: (index) => {
                const tm = this.tabManager, keep = at(index);
                const others = tm.otherTabs(keep);
                // First, so closing them never opens one on its way out.
                if (others.includes(tm.activeTabIndex))
                    tm.showTab(keep);
                for (const i of others)
                    tm.askToClose(i, () => tm.removeTab(i));
            },
            // Alt+Home: the home page, which here is the new-tab page.
            home: () => {
                try { this.tabManager?.openInternalPage?.('home'); }
                catch (e) { log.debug('shortcuts', 'home', e); }
            },
            reopenClosedTab: () => {
                this.reopenClosedTab();
            },
            // Duplicate active tab (opens in background)
            duplicateTab: (index) => {
                // After this tab, with its history.
                if (this.tabManager.duplicateTab?.(at(index)) != null)
                    return;
                const url = this.tabManager.tab(at(index))?.url;
                if (url && url !== 'newtab' && !require('../app-paths').isAppFileUrl(url)) {
                    let title = url;
                    try {
                        title = new URL(url).hostname;
                    }
                    catch (e) { log.debug('shortcuts', 'openPrivateWindow', e); }
                    this.tabManager.createLazyTab(url, title, false, false, true, true);
                }
                // Nothing to duplicate means nothing happens. It used to open a
                // blank tab, which is not a duplicate of anything.
            },
            nextTab: () => this.switchToNextTab(),
            previousTab: () => this.switchToPreviousTab(),
            ...selectTab,
            selectLastTab: () => {
                const tabIndexes = this._orderedTabIndexes();
                if (tabIndexes.length > 0)
                    this.tabManager.showTab(tabIndexes[tabIndexes.length - 1]);
            },
            ...selectSpace,
            previousSpace: () => this.switchSpaceBy(-1),
            nextSpace: () => this.switchSpaceBy(1),
            // Tab search, as Chrome's Ctrl+Shift+A: the new-tab page in its tab-search
            // mode — type to filter this space's open tabs, Enter jumps, Esc returns.
            tabSearch: () => {
                try { this.tabManager.openTabSearch(); }
                catch (e) { log.debug('shortcuts', 'tab search', e); }
            },
            // Space switcher (P2-7): open the #space-header menu in the renderer.
            spaceSwitcher: () => {
                try { this.mainWindow.webContents.send('open-space-switcher'); }
                catch (e) { log.debug('shortcuts', 'space switcher', e); }
            },
            // Clear browsing data (P2-7): Settings, opened to the privacy section.
            clearBrowsingData: () => {
                this.openPage('settings', 'privacy');
            },
            // Split view toggles the active tab against the last one you were on.
            toggleSplit: () => {
                this.tabManager.toggleSplit();
            },
            togglePin: (index) => {
                this.tabManager.pinTab(at(index));
            },
            toggleMute: (index) => {
                this.tabManager.muteTab(at(index));
            },
        };
    }
    // ── Navigation commands ────────────────────────────────────────────────────
    navigationCommandHandlers() {
        // Back / Forward — Alt+Left/Right (the Windows & Linux standard). NOT
        // Ctrl+Left/Right: that is "move by word" in every text field, so binding
        // it to navigation hijacked cursor movement in the address bar and page
        // inputs. macOS additionally gets Cmd+[ / Cmd+] and Cmd+Left / Cmd+Right,
        // where those ARE the platform's back/forward.
        return {
            back: (index = this.tabManager.activeTabIndex) => {
                this.tabManager.goBack(index);
            },
            forward: (index = this.tabManager.activeTabIndex) => {
                this.tabManager.goForward(index);
            },
            reload: (index = this.tabManager.activeTabIndex) => {
                afterKeyPress(() => this.tabManager.reload(index));
            },
            // Hard reload (ignore cache)
            hardReload: (index = this.tabManager.activeTabIndex) => {
                afterKeyPress(() => this.tabManager.reload(index, { ignoreCache: true }));
            },
            // Stop loading — only intercepts when the page is actually loading;
            // returns false otherwise so Escape reaches the web page normally.
            stop: () => this.stopOrLeaveFullScreen(),
        };
    }
    stopOrLeaveFullScreen() {
        // A page dialog is up: Escape is its answer (features/page-dialogs.js).
        if (this.getWindowRecord?.()?.pageDialogShown != null)
            return false;
        /* Escape always leaves a page's own full screen (a video's), even
           when the page keeps the key to itself — YouTube does. Chromium's
           exclusive-access handler sees the key too (so it still passes
           through), but exiting from here does not depend on it. */
        if (this.tabManager?.isHtmlFullScreen) {
            const wc = this.activeTab()?.webContents;
            const tm = this.tabManager;
            // The page never reached its full screen (the request still
            // pending, or it went away): leave the window's side of it.
            const force = () => {
                if (!tm.isHtmlFullScreen || this.mainWindow.isDestroyed())
                    return;
                const ownWindowFs = tm.htmlFullScreenRequested;
                tm.isHtmlFullScreen = false;
                if (ownWindowFs && this.mainWindow.isFullScreen())
                    this.mainWindow.setFullScreen(false);
                else
                    tm.resizeAllTabs();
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
            return; // preventDefault
        }
        return false; // pass through to page
    }
    // ── Address bar commands ───────────────────────────────────────────────────
    addressBarCommandHandlers() {
        const focusChrome = () => {
            try { this.mainWindow.webContents.focus(); }
            catch (e) { log.debug('shortcuts', 'focus chrome', e); }
        };
        /* Field first, keyboard second. When the chrome gains focus with no
           text field active it hands focus straight back to the page
           (renderer.js, the alt-tab 'focus' handler). Focusing the chrome
           first and selecting the bar after lost that race: the bar painted
           selected while every key went on into the page (measured with real
           keys). So the bar is made the active element first. */
        const inBar = (js, what) => this.mainWindow.webContents.executeJavaScript(js)
            .catch((e) => log.debug('shortcuts', what, e))
            .finally(focusChrome);
        const focusBar = () => inBar('try { const el = document.getElementById("searchBar"); if (el) { el.focus(); el.select(); } } catch {}', 'focus bar');
        return {
            focusAddressBar: focusBar, // Ctrl+K, Ctrl+L, and Alt+D (Windows / Edge convention)
            // Ctrl+E: the address bar in SEARCH mode — focused with a leading "?",
            // which makes whatever follows a search even if it looks like an
            // address (toNavigableUrl in renderer/lib/util.js).
            searchInAddressBar: () => inBar('try { const el = document.getElementById("searchBar"); if (el) { el.focus(); el.value = "?"; el.setSelectionRange(1, 1); el.dispatchEvent(new Event("input", { bubbles: true })); } } catch {}', 'search in bar'),
            // F6 cycles the three panes, as in other browsers: page → address
            // bar → tab list (the sidebar, or the strip on top) → page. Shift+F6
            // goes the other way. The tab list is skipped while it's hidden
            // (compact mode). Tab then walks within a pane.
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
        // The active row, if the tab list is on screen; resolves whether it took focus.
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
            // From the page: forward to the bar, back to the tab list.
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
                // In the toolbar (or anywhere else in the chrome).
                if (dir > 0)
                    return focusTabs().then((ok) => { if (!ok) focusPage(); });
                return focusPage();
            });
    }
    // ── Page commands ──────────────────────────────────────────────────────────
    pageCommandHandlers() {
        const viewOf = (index) => (index === undefined ? this.activeTab() : this.tabManager.tab(index)?.view);
        return {
            find: (index) => {
                const tab = viewOf(index);
                if (tab && this.tabManager.findDialog) {
                    this.tabManager.findDialog.show(tab);
                }
            },
            // Find next / previous (P0-8). Ctrl+G / F3 and the Shift variants are the
            // standard "repeat the last find" keys. The dialog's handleNext/Previous
            // are internally guarded: no-op until there is a search term + active tab,
            // so pressing them cold does nothing rather than erroring.
            findNext: () => this.tabManager.findDialog?.handleNext(),
            findPrevious: () => this.tabManager.findDialog?.handlePrevious(),
            // Open the downloads panel (P0-8). The renderer owns the panel, so this
            // just pokes the chrome; initDownloads listens for it.
            downloads: () => {
                try { this.mainWindow.webContents.send('downloads:shortcut-open'); }
                catch (e) { log.debug('shortcuts', 'downloads:shortcut-open', e); }
            },
            print: (index) => {
                viewOf(index)?.webContents.print();
            },
            // View page source — in front, in a new tab beside this one.
            viewSource: (index) => {
                this.tabManager.openSource(viewOf(index));
            },
            savePage: (index) => {
                const tab = viewOf(index);
                if (tab)
                    require('./download-manager').savePage(this.mainWindow, tab.webContents);
            },
            // Undo / Redo are NOT bound. Every text field already undoes on its
            // own, and this route sees keys from every surface: binding them here
            // undid only a focused TAB or the chrome, and swallowed the key in the
            // find bar, the bookmark prompt and every other popup with a text box.
            zoomIn: () => this.zoomIn(),
            zoomOut: () => this.zoomOut(),
            zoomReset: () => this.resetZoom(),
        };
    }
    // ── Browser UI commands ────────────────────────────────────────────────────
    browserCommandHandlers() {
        const toggleReader = (index) => {
            if (this.tabManager)
                this.tabManager.toggleReader(index ?? this.tabManager.activeTabIndex);
        };
        return {
            settings: () => {
                this.openPage('settings');
            },
            passwords: () => this.openPage('settings', 'passwords'),
            extensions: () => this.openPage('settings', 'extensions'),
            // Settings › Shortcuts — the searchable, editable list. No key of its own.
            shortcutSheet: () => this.openPage('settings', 'shortcuts'),
            // History — Cmd+Y (macOS, Chrome convention) or Ctrl+H (Windows/Linux)
            history: () => {
                this.openPage('history');
            },
            bookmarksPage: () => {
                this.openPage('bookmarks');
            },
            // Add bookmark (triggers the bookmark prompt in the renderer)
            bookmarkPage: () => {
                this.mainWindow.webContents.send('bookmark-add-from-bar');
            },
            // Bookmark all tabs — this space's web tabs into a new folder.
            bookmarkAllTabs: () => {
                this.tabManager?.bookmarkAllTabs?.().catch?.((e) => log.warn('shortcuts', 'bookmark all tabs', e));
            },
            toggleBookmarkBar: () => {
                this.mainWindow.webContents.send('toggle-bookmark-bar');
            },
            // Compact mode: hide the sidebar; the page goes full-bleed. Per window.
            // On Ctrl+\ (Cmd+\) — Ctrl+\ is unused by Chrome, and avoids the
            // Shift+\ = "|" layout trap of this produced-character matcher.
            toggleCompact: () => {
                if (!this.tabManager)
                    return;
                // The same path as the button and the menu (organize.js), so a
                // sidebar peek is put away with it.
                try { this.tabManager.toggleCompact(); }
                catch (e) { log.debug('shortcuts', 'registerBrowserShortcuts', e); }
            },
            // Toggle tab bar side (left sidebar ⇄ classic top strip).
            // Applies to every window: chrome reflows + page bounds resize.
            toggleTabBarSide: () => {
                const p = this.tabManager?.persistence;
                if (!p || !this.windowManager)
                    return;
                const next = (p.get('tabBarSide') ?? 'side') === 'top' ? 'side' : 'top';
                // One shared path (persist + reflow every window) — see setTabBarSide.
                this.windowManager.setTabBarSide(next);
            },
            toggleFocusMode: () => {
                const windowRecord = this.getWindowRecord();
                if (windowRecord)
                    focusMode.toggle(windowRecord);
            },
            // Reader view — Cmd/Ctrl+Alt+R (a common convention), and
            // Alt+Shift+R, the key Chrome gives its reading mode.
            toggleReader,
            pictureInPicture: () => {
                if (this.tabManager)
                    this.tabManager.togglePictureInPicture(this.tabManager.activeTabIndex);
            },
        };
    }
    // ── Window commands ────────────────────────────────────────────────────────
    windowCommandHandlers() {
        return {
            // F10 focuses the menu: on Windows that is the in-chrome menu bar (the
            // same one an Alt tap opens). Elsewhere the native menu bar owns F10.
            menuBar: () => {
                try { require('./menu-bar').toggle(this.getWindowRecord()); }
                catch (e) { log.debug('shortcuts', 'F10 menu bar', e); }
            },
            // Alt+F / Alt+E open the app menu, as they open Chrome's. (A bare Alt
            // tap still opens the menu bar; these are chords, so they don't.)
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
            // Fullscreen — F11 (all platforms) + Ctrl+Cmd+F (macOS native shortcut)
            fullScreen: () => this.toggleFullScreen(),
            closeWindow: () => {
                if (this.tabManager)
                    this.tabManager.allowClose = true;
                if (!this.mainWindow.isDestroyed())
                    this.mainWindow.close();
            },
        };
    }
    // ── Developer commands ─────────────────────────────────────────────────────
    developerCommandHandlers() {
        // Devtools open for web content only — internal chrome pages (new tab,
        // settings, history, …) are app UI and stay closed outside --dev runs.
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
            // F12, Ctrl+Shift+I, and Ctrl+Shift+J — Chrome's "open the page's
            // console" (P1-7). Electron exposes no API to pre-select the Console
            // panel, so that opens the active page's devtools — which is what the
            // key means to muscle memory, in packaged builds too, not only --dev.
            devTools: () => {
                const tab = this.activeTab();
                if (tab && devtoolsAllowed(tab.webContents))
                    tab.webContents.toggleDevTools();
            },
            // Renderer devtools (for debugging the chrome UI itself) moves to a
            // dev-only combo so it never shadows the page console above.
            chromeDevTools: () => {
                if (process.argv.includes('--dev'))
                    this.mainWindow.webContents.toggleDevTools();
            },
            // The active space's tabs, saved to reopen later (features/tab-shelf.js).
            // No key of its own: the command bar offers it.
            saveSession: () => {
                try { require('./tab-shelf').saveSpace(this.getWindowRecord()); }
                catch (e) { log.error('shortcuts', 'save session', e); }
            },
            // The active tab's site in its own window (features/site-apps.js).
            installApp: () => {
                const windowRecord = this.getWindowRecord();
                try { require('./site-apps').installFromTab(windowRecord, windowRecord?.tabs?.activeTabIndex); }
                catch (e) { log.error('shortcuts', 'install app', e); }
            },
            // Shift+Esc — processes, memory and CPU (features/task-manager.js).
            taskManager: () => {
                try { require('./task-manager').open(); }
                catch (e) { log.error('shortcuts', 'task manager', e); }
            },
        };
    }
    // ── Application commands (macOS only — see features/commands.js) ──────────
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
            // Close all windows (keep app running — macOS style)
            closeAllWindows: () => {
                if (this.windowManager) {
                    allowEveryWindowToClose();
                    this.windowManager.closeAllWindows();
                }
            },
        };
    }
    // ── Registration ───────────────────────────────────────────────────────────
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
    // Callbacks may return false to suppress preventDefault (lets the event reach the page).
    registerShortcut(accelerator, callback) {
        if (!this.shortcuts.has(accelerator)) {
            const parsed = parseAccelerator(accelerator);
            const bucket = this._byKey.get(parsed.key) ?? [];
            bucket.push({ accelerator, parsed, order: this._nextOrder++ });
            this._byKey.set(parsed.key, bucket);
        }
        this.shortcuts.set(accelerator, callback);
    }
    // ── Accelerator matching ───────────────────────────────────────────────────
    matchesAccelerator(input, accelerator) {
        return parsedMatches(parseAccelerator(accelerator), input);
    }
    /** The first-registered accelerator `input` matches, or null. */
    findShortcut(input) {
        let best = null;
        for (const key of inputKeys(input)) {
            for (const entry of this._byKey.get(key) ?? []) {
                if (best && entry.order > best.order)
                    break; // a bucket is in registration order
                if (modifiersMatch(entry.parsed, input)) {
                    best = entry;
                    break;
                }
            }
        }
        return best ? { accelerator: best.accelerator, callback: this.shortcuts.get(best.accelerator) } : null;
    }
    // ── Tab cycling helpers ────────────────────────────────────────────────────
    switchToNextTab() {
        const indexes = this._orderedTabIndexes();
        const current = indexes.indexOf(this.tabManager.activeTabIndex);
        if (current !== -1)
            this.tabManager.showTab(indexes[(current + 1) % indexes.length]);
    }
    switchToPreviousTab() {
        const indexes = this._orderedTabIndexes();
        const current = indexes.indexOf(this.tabManager.activeTabIndex);
        if (current !== -1)
            this.tabManager.showTab(indexes[(current - 1 + indexes.length) % indexes.length]);
    }
    switchToTabByNumber(number) {
        const indexes = this._orderedTabIndexes();
        if (number >= 1 && number <= indexes.length)
            this.tabManager.showTab(indexes[number - 1]);
    }
    // ── Space switching (P2-6) ───────────────────────────────────────────────
    // Spaces are spaces here; switching is renderer-driven, so main asks the
    // renderer to switch via the same 'switch-to-workspace' channel the auto-
    // switch uses. spaces.list() is the foot order.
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
            const cur = String(this.tabManager?.spaceId ?? '1');
            const i = list.findIndex(p => String(p.id) === cur);
            const next = list[((i < 0 ? 0 : i) + step + list.length) % list.length];
            if (next)
                this.mainWindow.webContents.send('switch-to-workspace', next.id);
        }
        catch (e) { log.debug('shortcuts', 'switchSpaceBy', e); }
    }
    _orderedTabIndexes() {
        // Visual (tab-bar) order, restricted to the CURRENT SPACE's live tabs.
        // The window keeps EVERY space's tabs alive in its records (see
        // features/tabs/organize.js), so filtering only by those let Ctrl+Tab /
        // Ctrl+Shift+Tab and Ctrl+1–9 walk straight into another space's tabs —
        // switching the whole window's context to a space you are not in. Cycling
        // must stay within the active space, exactly like the sidebar shows.
        const inWs = this.tabManager.tabsInSpace(this.tabManager.spaceId);
        // ...and in the order they are DRAWN: pinned tabs and folders are
        // grouped first, which tabOrder doesn't know. The renderer reports its
        // drawn order (ipc 'tabs:visual-order'); any tab it hasn't reported yet
        // falls in after, in tabOrder.
        const visual = this.tabManager.visualOrder;
        if (!Array.isArray(visual) || !visual.length)
            return inWs;
        const live = new Set(inWs);
        const drawn = visual.filter(i => live.has(i));
        const seen = new Set(drawn);
        return [...drawn, ...inWs.filter(i => !seen.has(i))];
    }
    // ── Zoom helpers ───────────────────────────────────────────────────────────
    // Each of these remembers the new level for the site (features/zoom.js), so
    // the next visit opens at the size the user chose.
    _setZoom(level) {
        const tab = this.activeTab();
        if (!tab)
            return;
        // Within Chrome's 25%–500% (the preset ends, zoom.ZOOM_FACTORS).
        const lo = zoom.stepLevel(-100, 'out'), hi = zoom.stepLevel(100, 'in');
        const clamped = Math.max(lo, Math.min(hi, level));
        tab.webContents.setZoomLevel(clamped);
        const idx = this.tabManager?.activeTabIndex;
        const url = this.tabManager?.tab(idx)?.url || '';
        zoom.remember(url, clamped, !this.tabManager?.tab(idx)?.private && !this.tabManager?.isPrivateWindow);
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
    /* F11 gives the PAGE the whole screen, as in other browsers (and the
       native build's "fullscreen" action): the sidebar and toolbar go too —
       they stayed, the window merely grown. F11 again brings them back
       (leave-full-screen clears the flag in features/tabs.js). */
    toggleFullScreen() {
        const on = !this.mainWindow.isFullScreen();
        if (this.tabManager)
            this.tabManager.pageFullScreen = on;
        this.mainWindow.setFullScreen(on);
        try { this.tabManager?.resizeAllTabs(); }
        catch (e) { log.warn('shortcuts', 'full screen relayout', e); }
    }
    // ── Lifecycle ──────────────────────────────────────────────────────────────
    unregisterAllShortcuts() {
        this.shortcuts.clear();
        this._byKey.clear();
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
/** webContents id of a Settings page recording a new key, or 0. */
Shortcuts.recordingFrom = 0;
module.exports = Shortcuts;