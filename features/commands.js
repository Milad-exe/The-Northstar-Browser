'use strict';
// every browser command: name, keys, when it's enabled, and its menu row
// what it does lives in shortcuts.js, menus and keys both end up there
// some hints differ from the real key on purpose, e.g. macOS shows Cmd+Left for Back
// in the menu bar and Cmd+[ in the page menu
const i18n = require('./i18n');
const log = require('./log');

// no filter = every platform
const MAC = 'darwin';
const NOT_MAC = '!darwin';
const WINDOWS = 'win32';

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// [accelerator, commandId, platforms?]. first match wins, so the order matters
const KEY_BINDINGS = Object.freeze([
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
    ['CmdOrCtrl+K', 'focusAddressBar'],
    ['CmdOrCtrl+L', 'focusAddressBar'],
    ['CmdOrCtrl+E', 'searchInAddressBar'],
    ['F6', 'cycleFocus'],
    ['Shift+F6', 'cycleFocusBack'],
    ['Alt+D', 'focusAddressBar'],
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
    ['CmdOrCtrl+,', 'settings'],
    ['CmdOrCtrl+Y', 'history', MAC],
    ['CmdOrCtrl+H', 'history', NOT_MAC],
    ['CmdOrCtrl+Shift+O', 'bookmarksPage'],
    ['CmdOrCtrl+D', 'bookmarkPage'],
    ['CmdOrCtrl+Shift+D', 'bookmarkAllTabs'],
    ['CmdOrCtrl+Shift+B', 'toggleBookmarkBar'],
    // not Ctrl+Shift+C, people expect that to inspect an element
    ['CmdOrCtrl+\\', 'toggleCompact'],
    ['CmdOrCtrl+Shift+S', 'toggleTabBarSide'],
    ['CmdOrCtrl+Shift+F', 'toggleFocusMode'],
    ['CmdOrCtrl+Alt+R', 'toggleReader'],
    ['Alt+Shift+R', 'toggleReader'],
    ['CmdOrCtrl+Alt+P', 'pictureInPicture'],
    ['F10', 'menuBar', WINDOWS],
    ['Alt+F', 'appMenu', NOT_MAC],
    ['Alt+E', 'appMenu', NOT_MAC],
    ['CmdOrCtrl+M', 'minimize'],
    ['F11', 'fullScreen'],
    ['Ctrl+Cmd+F', 'fullScreen', MAC],
    ['CmdOrCtrl+Shift+W', 'closeWindow'],
    // Windows sends Alt+F4 to a frameless window as a key press and never closes it
    ['Alt+F4', 'closeWindow', WINDOWS],
    ['F12', 'devTools'],
    ['CmdOrCtrl+Shift+I', 'devTools'],
    ['CmdOrCtrl+Shift+J', 'devTools'],
    ['CmdOrCtrl+Alt+Shift+J', 'chromeDevTools'],
    ['Shift+Escape', 'taskManager'],
    // mac only, Ctrl+Q is too easy to hit when you meant Ctrl+W
    ['CmdOrCtrl+Q', 'quit', MAC],
    ['CmdOrCtrl+Shift+Q', 'closeAllWindows', MAC],
].map(Object.freeze));

const hasTab = (tabs, i) => tabs.records.has(i);
const isWebTab = (tabs, i) => /^https?:/i.test(tabs.tab(i)?.url || '');
const canInspect = (tabs, i) => isWebTab(tabs, i) || (hasTab(tabs, i) && process.argv.includes('--dev'));
const isMuted = (tabs, i) => !!tabs?.tab(i)?.view?.webContents?.isAudioMuted?.();
const isPinned = (tabs, i) => !!tabs?.tab(i)?.pinned;

// label: menu name, or (tabs, tab) => name
// key: translation key
// short: name in a tab's own menu, w/o the word "tab"
// listed: name in the command bar and Settings > Shortcuts, if the menu name doesn't work there
// enabled, checked: (tabs, tab) => bool, no `enabled` = always
// glyph: icon, if the name doesn't pick one (menu-glyphs.js)
// hint: keys to show if not the first bound one, a string or per platform with `default`
// pageMenuHint: same, for the page's context menu
const COMMANDS = Object.freeze({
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
    // the native macOS Tabs menu registers these as Ctrl+Tab, Cmd+Tab belongs to the OS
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
    devTools: { label: 'Developer tools', enabled: canInspect, hint: { darwin: 'Cmd+Alt+I', default: 'CmdOrCtrl+Shift+I' } },
    chromeDevTools: { label: 'Developer tools for the browser' },
    taskManager: { label: 'Task manager' },
    // no handlers, the field, the OS or the menu itself does these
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

let overrides = {};

// Ctrl and CmdOrCtrl count as the same key here
const accelKey = (a) => String(a).split('+').map((p) => p.trim().toLowerCase())
    .map((p) => (p === 'cmdorctrl' || p === 'commandorcontrol' || p === 'control' ? 'ctrl' : p === 'command' ? 'cmd' : p))
    .sort().join('+');

const MODIFIERS = new Set(['CmdOrCtrl', 'Ctrl', 'Cmd', 'Alt', 'Shift']);
// modifiers + one key, or a bare F1-F24. a bare letter would steal typing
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

// from the customShortcuts setting. drops unknown commands and bad keys, returns the rest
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

// in match order, the user's own keys first
const bindingsFor = (platform = process.platform) => {
    const custom = Object.entries(overrides).flatMap(([command, keys]) => keys.map((accelerator) => ({ accelerator, command })));
    const taken = new Set(custom.map((b) => accelKey(b.accelerator)));
    const builtIn = KEY_BINDINGS
        .filter(([accelerator, command, filter]) => appliesTo(filter, platform) && !(command in overrides) && !taken.has(accelKey(accelerator)))
        .map(([accelerator, command]) => ({ accelerator, command }));
    return [...custom, ...builtIn];
};
// ignores the user's own keys
const defaultKeys = (id, platform = process.platform) => KEY_BINDINGS
    .filter(([, command, filter]) => command === id && appliesTo(filter, platform)).map(([a]) => a);

const resolveHint = (hint, platform) => {
    if (hint == null || typeof hint === 'string')
        return hint ?? null;
    return hint[platform] ?? hint.default ?? null;
};

// the hint if there is one, else the first bound key, else null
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

const commandIds = () => Object.keys(COMMANDS);

// { id, label, accelerator?, glyph?, enabled, checked? }
// `tab` defaults to the active one. w/o `tabs` the row is always enabled
const describe = (id, { tabs = null, tab = null, surface, platform = process.platform } = {}) => {
    const command = COMMANDS[id];
    if (!command)
        throw new Error(`no such command: ${id}`);
    const i = tabs ? tab ?? tabs.activeTabIndex : null;
    // asks live pages, and one can be closing under the menu
    // if it throws, leave the row enabled, the handler checks again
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

// false if it couldn't, e.g. the tab closed since the menu opened
const run = (id, { tabs = null, tab = null } = {}) => {
    if (!tabs?.shortcuts || (tab != null && !tabs.records.has(tab)))
        return false;
    return tabs.shortcuts.run(id, tab ?? undefined);
};

const menuItem = (id, at = {}) => {
    const { label, accelerator: keys, glyph, enabled, checked } = describe(id, at);
    return {
        label, enabled,
        ...(keys ? { accelerator: keys } : {}),
        registerAccelerator: false, // just the hint, shortcuts.js owns the key
        ...(glyph ? { glyph } : {}),
        ...(checked === undefined ? {} : { type: 'checkbox', checked }),
        click: () => { run(id, at); },
    };
};

// rows for tab search (Ctrl+Shift+A): [id, extra search words]
// only commands for the window or its active tab, they run after you're back on the tab you came
// from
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

const listed = (id) => COMMANDS[id]?.listed || COMMANDS[id]?.label || id;
const GROUPS = [
    ['Tabs and windows', /^(new|close|reopen|duplicate|select|next|previous|tabSearch|togglePin|toggleSplit|spaceSwitcher|saveSession|installApp|minimize|fullScreen|openIsolated|home|quit)/],
    ['Navigation', /^(back|forward|reload|hardReload|stop|focusAddressBar|searchInAddressBar|cycleFocus|cycleFocusBack)$/],
    ['Page', /^(find|print|savePage|viewSource|zoom|toggleReader|pictureInPicture|bookmarkPage|bookmarkAllTabs)/],
    ['Browser', /^(settings|shortcutSheet|history|downloads|bookmarksPage|toggle|clearBrowsingData|menuBar|appMenu)/],
    ['Developer', /^(devTools|chromeDevTools|taskManager)$/],
];
// everything with a key or a spot in the command bar, for Settings > Shortcuts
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

const paletteActions = (platform = process.platform) => PALETTE.map(([id, keywords]) => ({
    id, label: listed(id), keywords, accelerator: accelerator(id, { platform }),
}));

module.exports = {
    describe, menuItem, run,
    KEY_BINDINGS, COMMANDS, PALETTE, bindingsFor, accelerator, commandIds, paletteActions,
    setOverrides, getOverrides, validAccelerator, accelKey, defaultKeys, shortcutSheet,
};
