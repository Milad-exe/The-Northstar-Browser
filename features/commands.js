'use strict';
/**
 * The command list: what every browser command is called, which keys it has,
 * when it can be used and how to run it. A menu names a command and gets the
 * finished row, so a command reads and acts the same wherever you pick it.
 *
 *   menuItem(id, { tabs, tab, surface }) — the row for an Electron template
 *   describe(id, …)                      — the same without the click (IPC)
 *   run(id, { tabs, tab })               — do it, on `tab` or the active tab
 *
 * What a command DOES is its handler in features/shortcuts.js, one per window;
 * a key press and a menu row both end there.
 *
 * Two tables, as Chrome keeps them:
 *  - KEY_BINDINGS — ordered rows of [accelerator, commandId, platforms?].
 *    features/shortcuts.js binds them in THIS order, and the first row that
 *    matches a keystroke wins, so the order is behaviour: keep it.
 *  - COMMANDS — per command, its name, state and the hint a menu shows beside
 *    it. With no explicit hint, a menu shows the command's first bound key on
 *    that platform. Menus never bind keys themselves (shortcuts.js owns every
 *    key through the central before-input-event route).
 *
 * Some hints differ from the bound key on purpose, to keep the menus exactly
 * as they were: macOS shows Cmd+Left for Back in the menu bar but Cmd+[ in
 * the page menu, and Developer Tools shows Cmd+Alt+I there.
 */
const i18n = require('./i18n');
const log = require('./log');

/** Row filters: a row without one is bound on every platform. */
const MAC = 'darwin';
const NOT_MAC = '!darwin';
const WINDOWS = 'win32';

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** [accelerator, commandId, platform filter?] — first match wins. */
const KEY_BINDINGS = Object.freeze([
    // Tabs and windows
    ['CmdOrCtrl+T', 'newTab'],
    ['CmdOrCtrl+Alt+T', 'newPrivateTab'],
    ['CmdOrCtrl+Alt+I', 'openIsolatedInstance'],
    ['CmdOrCtrl+N', 'newWindow'],
    ['CmdOrCtrl+Shift+N', 'newPrivateWindow'],
    ['CmdOrCtrl+Shift+P', 'newPrivateWindow'],
    ['CmdOrCtrl+W', 'closeTab'],
    ['Ctrl+F4', 'closeTab', NOT_MAC],
    ['Alt+Home', 'home'],
    ['CmdOrCtrl+Shift+T', 'reopenClosedTab'],
    ['CmdOrCtrl+Shift+K', 'duplicateTab'],
    ['CmdOrCtrl+Tab', 'nextTab'],
    ['CmdOrCtrl+Shift+Tab', 'previousTab'],
    ['Ctrl+PageDown', 'nextTab', NOT_MAC],
    ['Ctrl+PageUp', 'previousTab', NOT_MAC],
    ...range(1, 8).map((n) => [`CmdOrCtrl+${n}`, `selectTab${n}`]),
    ['CmdOrCtrl+9', 'selectLastTab'],
    ...range(1, 9).map((n) => [`CmdOrCtrl+Alt+${n}`, `selectSpace${n}`]),
    ['CmdOrCtrl+Alt+Up', 'previousSpace'],
    ['CmdOrCtrl+Alt+Down', 'nextSpace'],
    ['CmdOrCtrl+Shift+A', 'tabSearch'],
    ['CmdOrCtrl+Shift+M', 'spaceSwitcher'],
    ['CmdOrCtrl+Shift+Delete', 'clearBrowsingData'],
    ['CmdOrCtrl+Shift+E', 'toggleSplit'],
    ['CmdOrCtrl+Shift+L', 'togglePin'],
    // Navigation
    ['Alt+Left', 'back'],
    ['Alt+Right', 'forward'],
    ['Cmd+[', 'back', MAC],
    ['Cmd+Left', 'back', MAC],
    ['Cmd+]', 'forward', MAC],
    ['Cmd+Right', 'forward', MAC],
    ['CmdOrCtrl+R', 'reload'],
    ['F5', 'reload', NOT_MAC],
    ['CmdOrCtrl+Shift+R', 'hardReload'],
    ['Escape', 'stop'],
    // Address bar
    ['CmdOrCtrl+K', 'focusAddressBar'],
    ['CmdOrCtrl+L', 'focusAddressBar'],
    ['CmdOrCtrl+E', 'searchInAddressBar'],
    ['F6', 'cycleFocus'],
    ['Shift+F6', 'cycleFocusBack'],
    ['Alt+D', 'focusAddressBar'],
    // Page
    ['CmdOrCtrl+F', 'find'],
    ['CmdOrCtrl+G', 'findNext'],
    ['F3', 'findNext'],
    ['CmdOrCtrl+Shift+G', 'findPrevious'],
    ['Shift+F3', 'findPrevious'],
    ['CmdOrCtrl+J', 'downloads'],
    ['CmdOrCtrl+P', 'print'],
    ['CmdOrCtrl+U', 'viewSource'],
    ['CmdOrCtrl+S', 'savePage'],
    ['CmdOrCtrl+Plus', 'zoomIn'],
    ['CmdOrCtrl+-', 'zoomOut'],
    ['CmdOrCtrl+0', 'zoomReset'],
    // Browser UI
    ['CmdOrCtrl+,', 'settings'],
    ['CmdOrCtrl+Y', 'history', MAC],
    ['CmdOrCtrl+H', 'history', NOT_MAC],
    ['CmdOrCtrl+Shift+O', 'bookmarksPage'],
    ['CmdOrCtrl+D', 'bookmarkPage'],
    ['CmdOrCtrl+Shift+D', 'bookmarkAllTabs'],
    ['CmdOrCtrl+Shift+B', 'toggleBookmarkBar'],
    // Ctrl+\, not Ctrl+Shift+C (Chrome's inspect element), P1-7.
    ['CmdOrCtrl+\\', 'toggleCompact'],
    ['CmdOrCtrl+Shift+S', 'toggleTabBarSide'],
    ['CmdOrCtrl+Shift+F', 'toggleFocusMode'],
    ['CmdOrCtrl+Alt+R', 'toggleReader'],
    ['Alt+Shift+R', 'toggleReader'],
    ['CmdOrCtrl+Alt+P', 'pictureInPicture'],
    // Window
    ['F10', 'menuBar', WINDOWS],
    ['Alt+F', 'appMenu', NOT_MAC],
    ['Alt+E', 'appMenu', NOT_MAC],
    ['CmdOrCtrl+M', 'minimize'],
    ['F11', 'fullScreen'],
    ['Ctrl+Cmd+F', 'fullScreen', MAC],
    ['CmdOrCtrl+Shift+W', 'closeWindow'],
    // Windows hands Alt+F4 to a frameless window's page as a key press and
    // never closes it; route it like every other window command.
    ['Alt+F4', 'closeWindow', WINDOWS],
    // Developer
    ['F12', 'devTools'],
    ['CmdOrCtrl+Shift+I', 'devTools'],
    ['CmdOrCtrl+Shift+J', 'devTools'],
    ['CmdOrCtrl+Alt+Shift+J', 'chromeDevTools'],
    ['Shift+Escape', 'taskManager'],
    // Application (mac only: Ctrl+Q on Windows/Linux was a slip away from Ctrl+W)
    ['CmdOrCtrl+Q', 'quit', MAC],
    ['CmdOrCtrl+Shift+Q', 'closeAllWindows', MAC],
].map(Object.freeze));

// ── State: each takes the window's Tabs and the tab the command is for ─────
const hasTab = (tabs, i) => tabs.records.has(i);
const isWebTab = (tabs, i) => /^https?:/i.test(tabs.tab(i)?.url || '');
const canInspect = (tabs, i) => isWebTab(tabs, i) || (hasTab(tabs, i) && process.argv.includes('--dev'));
const isMuted = (tabs, i) => !!tabs?.tab(i)?.view?.webContents?.isAudioMuted?.();
const isPinned = (tabs, i) => !!tabs?.tab(i)?.pinned;

/**
 * What each command is.
 *  label    its name in a menu, or (tabs, tab) => name when that depends on state
 *  key      the name's translation (locales/)
 *  short    its name in a tab's own menu, where "tab" goes without saying
 *  listed   its name where no tab is in view (the command bar, Settings ›
 *           Shortcuts), when that can't be the menu name
 *  enabled  (tabs, tab) => can it be used now (absent: always)
 *  checked  (tabs, tab) => is it on, for a command that is an on/off choice
 *  glyph    its icon, where the name alone doesn't pick one (menu-glyphs.js)
 *  hint     the keys shown, when not its first bound key: a string, or per
 *           platform with `default` for the rest. pageMenuHint overrides it in
 *           the page's context menu.
 * The editing rows and Inspect have no handler: the field, the OS or the menu
 * that shows them does the work.
 */
const COMMANDS = Object.freeze({
    // Tabs and windows
    newTab: { label: 'New tab', key: 'chrome.newTab', glyph: 'plus' },
    newPrivateTab: { label: 'New private tab', key: 'menu.newPrivateTab' },
    openIsolatedInstance: { label: 'New isolated window' },
    newWindow: { label: 'New window', key: 'menu.newWindow' },
    newPrivateWindow: { label: 'New private window', key: 'menu.newPrivateWindow' },
    closeTab: { label: 'Close tab', short: 'Close', glyph: 'close', enabled: hasTab },
    closeOtherTabs: { label: 'Close other tabs', short: 'Close all but this', enabled: (tabs, i) => tabs.otherTabs(i).length > 0 },
    home: { label: 'Home page' },
    reopenClosedTab: {
        label: 'Reopen closed tab', key: 'closed.reopenTab',
        enabled: (tabs) => (tabs.closedTabHistory || []).some((t) => t?.url && t.url !== 'newtab'),
    },
    duplicateTab: { label: 'Duplicate tab', short: 'Duplicate', glyph: 'duplicate', enabled: hasTab },
    togglePin: {
        label: (tabs, i) => (isPinned(tabs, i) ? 'Unpin tab' : 'Pin tab'),
        short: (tabs, i) => (isPinned(tabs, i) ? 'Unpin' : 'Pin'),
        listed: 'Pin or unpin tab',
        glyph: (tabs, i) => (isPinned(tabs, i) ? 'unpin' : 'pin'),
        enabled: hasTab,
    },
    toggleMute: {
        label: (tabs, i) => (isMuted(tabs, i) ? 'Unmute tab' : 'Mute tab'),
        listed: 'Mute or unmute tab',
        glyph: (tabs, i) => (isMuted(tabs, i) ? 'unmute' : 'mute'),
        enabled: hasTab,
    },
    toggleSplit: { label: 'Split view' },
    // The native macOS Tabs menu registers these, as Ctrl+Tab (Cmd+Tab is the OS's).
    nextTab: { label: 'Next tab', hint: { darwin: 'Ctrl+Tab' } },
    previousTab: { label: 'Previous tab', hint: { darwin: 'Ctrl+Shift+Tab' } },
    ...Object.fromEntries(range(1, 8).map((n) => [`selectTab${n}`, { label: `Tab ${n}` }])),
    selectLastTab: { label: 'Last tab' },
    ...Object.fromEntries(range(1, 9).map((n) => [`selectSpace${n}`, { label: `Space ${n}` }])),
    previousSpace: { label: 'Previous space' },
    nextSpace: { label: 'Next space' },
    spaceSwitcher: { label: 'Switch space' },
    tabSearch: { label: 'Search tabs and commands' },
    saveSession: { label: 'Save tabs as session' },
    installApp: { label: 'Open site as app' },
    minimize: { label: 'Minimize window' },
    fullScreen: { label: 'Full screen', hint: { darwin: 'Ctrl+Cmd+F' } },
    closeWindow: { label: 'Close window' },
    // Navigation
    back: {
        label: 'Back', key: 'chrome.back', enabled: (tabs, i) => !!tabs.navigationHistory.canGoBack(i),
        hint: { darwin: 'Cmd+Left' }, pageMenuHint: { darwin: 'Cmd+[' },
    },
    forward: {
        label: 'Forward', key: 'chrome.forward', enabled: (tabs, i) => !!tabs.navigationHistory.canGoForward(i),
        hint: { darwin: 'Cmd+Right' }, pageMenuHint: { darwin: 'Cmd+]' },
    },
    reload: { label: 'Reload', key: 'chrome.reload', glyph: 'reload', enabled: hasTab },
    hardReload: { label: 'Reload without cache', enabled: hasTab },
    stop: { label: 'Stop loading' },
    focusAddressBar: { label: 'Focus address bar' },
    searchInAddressBar: { label: 'Search in address bar' },
    cycleFocus: { label: 'Move focus between bars' },
    cycleFocusBack: { label: 'Move focus between bars, backwards' },
    // Page
    find: { label: 'Find in page', key: 'menu.find', enabled: hasTab },
    findNext: { label: 'Find next' },
    findPrevious: { label: 'Find previous' },
    print: { label: 'Print…', key: 'menu.print', enabled: hasTab },
    savePage: { label: 'Save page as…', key: 'menu.savePage', enabled: isWebTab },
    viewSource: { label: 'View page source', enabled: isWebTab },
    toggleReader: {
        label: (tabs, i) => (tabs?.tab(i)?.reading ? 'Exit reader view' : 'Open in reader view'),
        listed: 'Reader view', enabled: hasTab,
    },
    pictureInPicture: { label: 'Picture in picture' },
    zoomIn: { label: 'Zoom in', key: 'menu.zoomIn', enabled: hasTab },
    zoomOut: { label: 'Zoom out', key: 'menu.zoomOut', enabled: hasTab },
    zoomReset: { label: 'Reset zoom', key: 'menu.zoomReset', enabled: hasTab },
    bookmarkPage: { label: 'Bookmark tab…', listed: 'Bookmark this page', enabled: isWebTab },
    bookmarkAllTabs: { label: 'Bookmark all tabs' },
    // Browser
    settings: { label: 'Settings', key: 'chrome.settings' },
    passwords: { label: 'Passwords', key: 'menu.passwords' },
    extensions: { label: 'Extensions', key: 'chrome.extensions' },
    shortcutSheet: { label: 'Keyboard shortcuts' },
    history: { label: 'History', key: 'menu.history', hint: { darwin: 'Cmd+Y' } },
    downloads: { label: 'Downloads', key: 'chrome.downloads' },
    bookmarksPage: { label: 'Bookmarks', key: 'menu.bookmarks' },
    clearBrowsingData: { label: 'Clear browsing data' },
    toggleBookmarkBar: {
        label: 'Bookmark bar', key: 'menu.bookmarkBar', listed: 'Show or hide bookmark bar',
        checked: (tabs) => !!tabs.persistence?.get('bookmarkBarVisible'),
    },
    toggleCompact: { label: 'Compact sidebar', listed: 'Compact mode', checked: (tabs) => !!tabs.sidebarCompact },
    toggleTabBarSide: {
        label: (tabs) => ((tabs?.persistence?.get('tabBarSide') ?? 'side') === 'top' ? 'Tabs on side' : 'Tabs on top'),
        listed: 'Move tabs to side or top',
    },
    toggleFocusMode: { label: 'Focus mode', key: 'chrome.focusMode' },
    menuBar: { label: 'Menu bar' },
    appMenu: { label: 'App menu' },
    quit: { label: 'Quit' },
    closeAllWindows: { label: 'Close all windows' },
    // Developer
    devTools: { label: 'Developer tools', enabled: canInspect, hint: { darwin: 'Cmd+Alt+I', default: 'CmdOrCtrl+Shift+I' } },
    chromeDevTools: { label: 'Developer tools for the browser' },
    taskManager: { label: 'Task manager' },
    // No handler of their own
    inspectElement: { label: 'Inspect element', hint: 'CmdOrCtrl+Shift+I' },
    undo: { label: 'Undo', hint: 'CmdOrCtrl+Z' },
    redo: { label: 'Redo', hint: { darwin: 'CmdOrCtrl+Shift+Z', default: 'CmdOrCtrl+Y' } },
    cut: { label: 'Cut', hint: 'CmdOrCtrl+X' },
    copy: { label: 'Copy', hint: 'CmdOrCtrl+C' },
    paste: { label: 'Paste', hint: 'CmdOrCtrl+V' },
    pasteAsPlainText: { label: 'Paste as plain text', hint: 'CmdOrCtrl+Shift+V' },
    selectAll: { label: 'Select all', hint: 'CmdOrCtrl+A' },
    emoji: { label: 'Emoji', hint: { darwin: 'Ctrl+Cmd+Space', default: 'Super+.' } },
});

const appliesTo = (filter, platform) => {
    if (!filter)
        return true;
    return filter.startsWith('!') ? platform !== filter.slice(1) : platform === filter;
};

// ── Your own keys (Settings › Shortcuts) ───────────────────────────────────
// customShortcuts: { commandId: [accelerator, …] } — a command listed here
// uses exactly these keys (an empty list = no key). Its rows come FIRST, so a
// key you chose wins over a built-in one, and a built-in row whose key you
// took for something else is dropped.
let overrides = {};

/** Normalise one accelerator for comparison (CmdOrCtrl and Ctrl are one key here). */
const accelKey = (a) => String(a).split('+').map((p) => p.trim().toLowerCase())
    .map((p) => (p === 'cmdorctrl' || p === 'commandorcontrol' || p === 'control' ? 'ctrl' : p === 'command' ? 'cmd' : p))
    .sort().join('+');

const MODIFIERS = new Set(['CmdOrCtrl', 'Ctrl', 'Cmd', 'Alt', 'Shift']);
/** A key you may bind: modifiers + one key; a bare key only if it is F1–F24.
 *  A plain letter or digit would steal typing, so it needs Ctrl, Cmd or Alt. */
function validAccelerator(a) {
    if (typeof a !== 'string' || a.length > 40)
        return false;
    const parts = a.split('+');
    const key = parts.pop();
    if (!key || parts.some((m) => !MODIFIERS.has(m)) || new Set(parts).size !== parts.length)
        return false;
    if (!/^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4])|Plus|-|=|,|\.|\/|\\|;|'|\[|\]|`|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Backspace|Space|Tab|Enter|Escape)$/.test(key))
        return false;
    if (/^F\d+$/.test(key))
        return true;
    const strong = parts.some((m) => m !== 'Shift');
    return strong;
}

/** Replace the overrides (from the `customShortcuts` setting). Unknown
 *  commands and invalid keys are dropped; returns what was kept. */
function setOverrides(value) {
    const known = new Set(commandIds());
    const next = {};
    for (const [id, keys] of Object.entries(value && typeof value === 'object' ? value : {})) {
        if (!known.has(id) || !Array.isArray(keys))
            continue;
        next[id] = [...new Set(keys.filter(validAccelerator))].slice(0, 3);
    }
    overrides = next;
    return next;
}
const getOverrides = () => overrides;

/**
 * The key bindings for `platform`, in match order — your own keys first.
 * @param {string} [platform]
 * @returns {{ accelerator: string, command: string }[]}
 */
const bindingsFor = (platform = process.platform) => {
    const custom = Object.entries(overrides).flatMap(([command, keys]) => keys.map((accelerator) => ({ accelerator, command })));
    const taken = new Set(custom.map((b) => accelKey(b.accelerator)));
    const builtIn = KEY_BINDINGS
        .filter(([accelerator, command, filter]) => appliesTo(filter, platform) && !(command in overrides) && !taken.has(accelKey(accelerator)))
        .map(([accelerator, command]) => ({ accelerator, command }));
    return [...custom, ...builtIn];
};
/** The built-in keys for a command, ignoring your own. */
const defaultKeys = (id, platform = process.platform) => KEY_BINDINGS
    .filter(([, command, filter]) => command === id && appliesTo(filter, platform)).map(([a]) => a);

const resolveHint = (hint, platform) => {
    if (hint == null || typeof hint === 'string')
        return hint ?? null;
    return hint[platform] ?? hint.default ?? null;
};

/**
 * The accelerator a menu shows for `id`: its explicit hint, else its first
 * bound key on the platform. Null when the command has neither.
 * @param {string} id
 * @param {{ platform?: string, surface?: 'pageMenu' }} [options]
 * @returns {string | null}
 */
const accelerator = (id, { platform = process.platform, surface } = {}) => {
    if (id in overrides)
        return overrides[id][0] ?? null;
    const entry = COMMANDS[id];
    const surfaceHint = surface === 'pageMenu' ? resolveHint(entry?.pageMenuHint, platform) : null;
    const hint = surfaceHint ?? resolveHint(entry?.hint, platform);
    if (hint)
        return hint;
    return bindingsFor(platform).find((b) => b.command === id)?.accelerator ?? null;
};

/** Every command id there is. */
const commandIds = () => Object.keys(COMMANDS);

// ── A command in a menu ────────────────────────────────────────────────────
/**
 * A command as a menu row: { id, label, accelerator?, glyph?, enabled, checked? }.
 * @param {string} id
 * @param {{ tabs?: object, tab?: number, surface?: 'pageMenu'|'tabMenu', platform?: string }} [at]
 *   `tabs` is the window's Tabs and `tab` the tab the command is for (default:
 *   the active one). Without `tabs` the row is stateless: always enabled.
 */
const describe = (id, { tabs = null, tab = null, surface, platform = process.platform } = {}) => {
    const command = COMMANDS[id];
    if (!command)
        throw new Error(`no such command: ${id}`);
    const i = tabs ? tab ?? tabs.activeTabIndex : null;
    /* State is asked of live pages, and one can be closing under the menu. A
       row that can't tell is left usable: its handler checks again. */
    const ask = (part, otherwise) => {
        if (typeof part !== 'function')
            return part ?? otherwise;
        try { return part(tabs, i); }
        catch (e) { log.debug('commands', id, e); return otherwise; }
    };
    const own = surface === 'tabMenu' ? command.short ?? command.label : command.label;
    const translated = command.key && own === command.label ? i18n.t(command.key) : null;
    const row = {
        id,
        label: translated && translated !== command.key ? translated : ask(own, command.listed || id),
        enabled: tabs ? !!ask(command.enabled, true) : true,
    };
    const keys = accelerator(id, { platform, surface });
    if (keys)
        row.accelerator = keys;
    const glyph = ask(command.glyph, null);
    if (glyph)
        row.glyph = glyph;
    if (command.checked && tabs)
        row.checked = !!ask(command.checked, false);
    return row;
};

/** Run a command in `tabs`' window, on `tab` or its active tab. False when it
 *  couldn't: no window, or a tab that has gone since the menu opened. */
const run = (id, { tabs = null, tab = null } = {}) => {
    if (!tabs?.shortcuts || (tab != null && !tabs.records.has(tab)))
        return false;
    return tabs.shortcuts.run(id, tab ?? undefined);
};

/** A command as an Electron menu item that runs it. Takes what describe takes. */
const menuItem = (id, at = {}) => {
    const { label, accelerator: keys, glyph, enabled, checked } = describe(id, at);
    return {
        label, enabled,
        ...(keys ? { accelerator: keys } : {}),
        registerAccelerator: false, // the hint only: shortcuts.js owns the key
        ...(glyph ? { glyph } : {}),
        ...(checked === undefined ? {} : { type: 'checkbox', checked }),
        click: () => { run(id, at); },
    };
};

/**
 * The command bar: the commands tab search (Ctrl+Shift+A) offers as rows once
 * you type, so every feature is reachable from the keyboard. [id, extra search
 * words]. Only commands that act on the window or its active tab belong here —
 * tab search runs them after returning to the tab it was opened from.
 */
const PALETTE = Object.freeze([
    ['newPrivateTab', 'incognito'],
    ['newWindow', ''],
    ['newPrivateWindow', 'incognito'],
    ['reopenClosedTab', 'undo restore'],
    ['duplicateTab', 'copy clone'],
    ['togglePin', 'essential'],
    ['toggleSplit', 'side by side tile'],
    ['spaceSwitcher', 'spaces profile'],
    ['toggleReader', 'reading mode article'],
    ['toggleCompact', 'hide sidebar toolbar'],
    ['toggleFocusMode', 'distraction timer'],
    ['toggleTabBarSide', 'sidebar vertical horizontal layout'],
    ['toggleBookmarkBar', 'bookmarks'],
    ['bookmarkPage', 'star save'],
    ['bookmarkAllTabs', 'save'],
    ['saveSession', 'workspace project later'],
    ['shortcutSheet', 'keys hotkeys rebind change'],
    ['installApp', 'install pwa window taskbar pin shortcut'],
    ['bookmarksPage', 'manager'],
    ['history', ''],
    ['downloads', ''],
    ['settings', 'preferences options'],
    ['clearBrowsingData', 'delete cookies cache'],
    ['taskManager', 'memory cpu performance process'],
    ['find', 'search'],
    ['print', ''],
    ['savePage', 'download'],
    ['viewSource', 'html'],
    ['pictureInPicture', 'pip video'],
    ['zoomIn', 'bigger'],
    ['zoomOut', 'smaller'],
    ['zoomReset', 'actual size'],
    ['fullScreen', ''],
    ['devTools', 'inspect console devtools'],
].map(Object.freeze));

/** A command's name in a list, where no tab is in view. */
const listed = (id) => COMMANDS[id]?.listed || COMMANDS[id]?.label || id;
const GROUPS = [
    ['Tabs and windows', /^(new|close|reopen|duplicate|select|next|previous|tabSearch|togglePin|toggleSplit|spaceSwitcher|saveSession|installApp|minimize|fullScreen|openIsolated|home|quit)/],
    ['Navigation', /^(back|forward|reload|hardReload|stop|focusAddressBar|searchInAddressBar|cycleFocus|cycleFocusBack)$/],
    ['Page', /^(find|print|savePage|viewSource|zoom|toggleReader|pictureInPicture|bookmarkPage|bookmarkAllTabs)/],
    ['Browser', /^(settings|shortcutSheet|history|downloads|bookmarksPage|toggle|clearBrowsingData|menuBar|appMenu)/],
    ['Developer', /^(devTools|chromeDevTools|taskManager)$/],
];
/**
 * The shortcut sheet (Settings › Shortcuts): every command with a key or a
 * place in the command bar, its label, group, current keys and built-in keys.
 */
const shortcutSheet = (platform = process.platform) => {
    const ids = [...new Set([...KEY_BINDINGS.filter(([, , f]) => appliesTo(f, platform)).map(([, id]) => id), ...PALETTE.map(([id]) => id)])];
    const all = bindingsFor(platform);
    return ids.map((id) => ({
        id, label: listed(id),
        group: (GROUPS.find(([, re]) => re.test(id)) || ['Other'])[0],
        keys: all.filter((b) => b.command === id).map((b) => b.accelerator),
        defaults: defaultKeys(id, platform),
        custom: id in overrides,
    }));
};

/** The command bar's rows: { id, label, keywords, accelerator }. */
const paletteActions = (platform = process.platform) => PALETTE.map(([id, keywords]) => ({
    id, label: listed(id), keywords, accelerator: accelerator(id, { platform }),
}));

module.exports = {
    describe, menuItem, run,
    KEY_BINDINGS, COMMANDS, PALETTE, bindingsFor, accelerator, commandIds, paletteActions,
    setOverrides, getOverrides, validAccelerator, accelKey, defaultKeys, shortcutSheet,
};
