'use strict';
/**
 * The command table: every browser command that has a keyboard shortcut, and
 * the one place its keys are written down.
 *
 * Two tables, as Chrome keeps them:
 *  - KEY_BINDINGS — ordered rows of [accelerator, commandId, platforms?].
 *    features/shortcuts.js binds them in THIS order, and the first row that
 *    matches a keystroke wins, so the order is behaviour: keep it.
 *  - COMMANDS — per command, the hint a menu shows beside it. With no explicit
 *    hint, a menu shows the command's first bound key on that platform.
 *
 * Menus (features/app-menu.js, features/tab-context-menu.js) read their hints
 * from accelerator(); they never bind keys themselves (shortcuts.js owns every
 * key through the central before-input-event route).
 *
 * Some hints differ from the bound key on purpose, to keep the menus exactly
 * as they were: macOS shows Cmd+Left for Back in the menu bar but Cmd+[ in
 * the page menu, and Developer Tools shows Cmd+Alt+I there.
 */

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

/**
 * Menu hints. A string applies everywhere; an object is keyed by platform
 * with `default` for the rest. `pageMenuHint` overrides `hint` in the page's
 * context menu. Commands with no keys of their own (the editing rows) are
 * display-only: the field or the OS handles the key.
 */
const COMMANDS = Object.freeze({
    back: { hint: { darwin: 'Cmd+Left' }, pageMenuHint: { darwin: 'Cmd+[' } },
    forward: { hint: { darwin: 'Cmd+Right' }, pageMenuHint: { darwin: 'Cmd+]' } },
    history: { hint: { darwin: 'Cmd+Y' } },
    fullScreen: { hint: { darwin: 'Ctrl+Cmd+F' } },
    devTools: { hint: { darwin: 'Cmd+Alt+I', default: 'CmdOrCtrl+Shift+I' } },
    // The native macOS Tabs menu registers these, as Ctrl+Tab (Cmd+Tab is the OS's).
    nextTab: { hint: { darwin: 'Ctrl+Tab' } },
    previousTab: { hint: { darwin: 'Ctrl+Shift+Tab' } },
    // Display-only
    inspectElement: { hint: 'CmdOrCtrl+Shift+I' },
    undo: { hint: 'CmdOrCtrl+Z' },
    redo: { hint: { darwin: 'CmdOrCtrl+Shift+Z', default: 'CmdOrCtrl+Y' } },
    cut: { hint: 'CmdOrCtrl+X' },
    copy: { hint: 'CmdOrCtrl+C' },
    paste: { hint: 'CmdOrCtrl+V' },
    pasteAsPlainText: { hint: 'CmdOrCtrl+Shift+V' },
    selectAll: { hint: 'CmdOrCtrl+A' },
    emoji: { hint: { darwin: 'Ctrl+Cmd+Space', default: 'Super+.' } },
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

/** Every command id the tables know of: the hinted ones and the bound ones. */
const commandIds = () => [...new Set([...Object.keys(COMMANDS), ...KEY_BINDINGS.map(([, id]) => id)])];


/**
 * The command bar: the commands tab search (Ctrl+Shift+A) offers as rows once
 * you type, so every feature is reachable from the keyboard. [id, label,
 * extra search words]. Only commands that act on the window or its active tab
 * belong here — tab search runs them after returning to the tab it was opened
 * from.
 */
const PALETTE = Object.freeze([
    ['newPrivateTab', 'New private tab', 'incognito'],
    ['newWindow', 'New window', ''],
    ['newPrivateWindow', 'New private window', 'incognito'],
    ['reopenClosedTab', 'Reopen closed tab', 'undo restore'],
    ['duplicateTab', 'Duplicate tab', 'copy clone'],
    ['togglePin', 'Pin or unpin tab', 'essential'],
    ['toggleSplit', 'Split view', 'side by side tile'],
    ['spaceSwitcher', 'Switch space', 'spaces profile'],
    ['toggleReader', 'Reader mode', 'reading article'],
    ['toggleCompact', 'Compact mode', 'hide sidebar toolbar'],
    ['toggleFocusMode', 'Focus mode', 'distraction timer'],
    ['toggleTabBarSide', 'Move tabs to side or top', 'sidebar vertical horizontal layout'],
    ['toggleBookmarkBar', 'Show or hide bookmarks bar', ''],
    ['bookmarkPage', 'Bookmark this page', 'star save'],
    ['bookmarkAllTabs', 'Bookmark all tabs', 'save'],
    ['saveSession', 'Save tabs as session', 'workspace project later'],
    ['shortcutSheet', 'Keyboard shortcuts', 'keys hotkeys rebind change'],
    ['installApp', 'Open site as app', 'install pwa window taskbar pin shortcut'],
    ['bookmarksPage', 'Bookmarks', 'manager'],
    ['history', 'History', ''],
    ['downloads', 'Downloads', ''],
    ['settings', 'Settings', 'preferences options'],
    ['clearBrowsingData', 'Clear browsing data', 'delete cookies cache'],
    ['taskManager', 'Task manager', 'memory cpu performance process'],
    ['find', 'Find in page', 'search'],
    ['print', 'Print', ''],
    ['savePage', 'Save page as', 'download'],
    ['viewSource', 'View page source', 'html'],
    ['pictureInPicture', 'Picture in picture', 'pip video'],
    ['zoomIn', 'Zoom in', 'bigger'],
    ['zoomOut', 'Zoom out', 'smaller'],
    ['zoomReset', 'Reset zoom', 'actual size'],
    ['fullScreen', 'Full screen', ''],
    ['devTools', 'Developer tools', 'inspect console devtools'],
].map(Object.freeze));

/** Labels for the bound commands the command bar doesn't list. */
const LABELS = Object.freeze({
    newTab: 'New tab', openIsolatedInstance: 'New isolated window', closeTab: 'Close tab', home: 'Home page',
    nextTab: 'Next tab', previousTab: 'Previous tab', selectLastTab: 'Last tab',
    previousSpace: 'Previous space', nextSpace: 'Next space', tabSearch: 'Search tabs and commands',
    back: 'Back', forward: 'Forward', reload: 'Reload', hardReload: 'Reload without cache', stop: 'Stop loading',
    focusAddressBar: 'Focus address bar', searchInAddressBar: 'Search in address bar', cycleFocus: 'Move focus between bars', cycleFocusBack: 'Move focus between bars, backwards',
    findNext: 'Find next', findPrevious: 'Find previous', menuBar: 'Menu bar', appMenu: 'App menu',
    minimize: 'Minimise window', closeWindow: 'Close window', chromeDevTools: 'Developer tools for the browser',
    quit: 'Quit', closeAllWindows: 'Close all windows',
    ...Object.fromEntries(range(1, 8).map((n) => [`selectTab${n}`, `Tab ${n}`])),
    ...Object.fromEntries(range(1, 9).map((n) => [`selectSpace${n}`, `Space ${n}`])),
});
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
    const label = Object.fromEntries(PALETTE.map(([id, l]) => [id, l]));
    const ids = [...new Set([...KEY_BINDINGS.filter(([, , f]) => appliesTo(f, platform)).map(([, id]) => id), ...PALETTE.map(([id]) => id)])];
    const all = bindingsFor(platform);
    return ids.map((id) => ({
        id, label: label[id] || LABELS[id] || id,
        group: (GROUPS.find(([, re]) => re.test(id)) || ['Other'])[0],
        keys: all.filter((b) => b.command === id).map((b) => b.accelerator),
        defaults: defaultKeys(id, platform),
        custom: id in overrides,
    }));
};

/** The command bar's rows: { id, label, keywords, accelerator }. */
const paletteActions = (platform = process.platform) => PALETTE.map(([id, label, keywords]) => ({
    id, label, keywords, accelerator: accelerator(id, { platform }),
}));

module.exports = {
    KEY_BINDINGS, COMMANDS, PALETTE, bindingsFor, accelerator, commandIds, paletteActions,
    setOverrides, getOverrides, validAccelerator, accelKey, defaultKeys, shortcutSheet,
};
