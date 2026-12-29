'use strict';
/**
 * Tab lifecycle hooks: what other features do when a tab is shown, closed,
 * navigated, or its page card moves.
 *
 * Tabs used to call each of these features by hand (several through lazy
 * requires buried in its methods), so adding a reaction to "a tab was shown"
 * meant editing the tabs engine. Now Tabs only announces the moment —
 * `lifecycle.emit('tab-shown', { tabs, prevIndex, index })` — and the
 * reactions are listed ONCE, in SUBSCRIBERS below.
 *
 * Rules that keep this a pure refactor of the old direct calls:
 *  - emit() is synchronous and runs subscribers in the order they are listed,
 *    at the exact point the direct call used to be. Where order matters it is
 *    noted next to the entry.
 *  - Each subscriber runs in its own try/catch and a failure is logged (with
 *    the scope and message the direct call used), never swallowed
 *    (CLAUDE.md invariant 11) and never allowed to stop the next subscriber
 *    or the tab operation that emitted.
 *  - Payloads carry the Tabs instance, not its window: subscribers resolve
 *    `tabs.getWindowRecord()` inside their own guard, as the direct calls did.
 *  - Modules that Tabs required eagerly are required eagerly here; modules it
 *    required lazily (inside a method) stay lazy, so load order is unchanged.
 *
 * Events:
 *   tab-shown          { tabs, prevIndex, index }  showTab made `index` active
 *   tab-closed         { tabs, index }             removeTab* dropped the tab's state
 *   tab-adopted        { tabs, index, webContents }  a tab came from another window, page running
 *   media-state        { tabs, index, playing }    a tab's media started/paused
 *   page-navigated     { tabs, webContents, url }  a tab's page loaded or navigated
 *   history-visited    { url, title, spaceId }   a real visit was recorded
 *   history-removed    { allHistory, urls, spaceId }  you deleted history (all of it, or `urls`)
 *   page-card-changed  { tabs }                    the active page card moved or changed
 *   layout-start       { tabs }                    resizeAllTabs, before measuring the page
 *   page-placed        { tabs }                    resizeAllTabs, the page views are placed
 *   layout-end         { tabs }                    resizeAllTabs, after every view is placed
 */
const log = require('./log');
const focusMode = require('./focus-mode');
const miniPlayer = require('./mini-player');

const handlers = new Map(); // event → [{ run, level, scope, message }]

/**
 * Subscribe `run(payload)` to `event`. The options name how a failure is
 * logged: { level: 'debug'|'warn'|…, scope, message }.
 */
function on(event, run, { level = 'warn', scope = 'lifecycle', message = event } = {}) {
    if (!handlers.has(event))
        handlers.set(event, []);
    handlers.get(event).push({ run, level, scope, message });
}

/** Run every subscriber of `event`, in order, each in its own guard. */
function emit(event, payload) {
    for (const h of handlers.get(event) || []) {
        try { h.run(payload); }
        catch (e) { log[h.level](h.scope, h.message, e); }
    }
}

// ── SUBSCRIBERS: the one list ────────────────────────────────────────────────
const SUBSCRIBERS = [
    // Mini player: hide when arriving at the media tab; show when walking away
    // from a tab that is still playing.
    ['tab-shown', ({ tabs, prevIndex, index }) => miniPlayer.onTabSwitch(tabs.getWindowRecord(), prevIndex, index),
        { level: 'debug', scope: 'tabs', message: 'prevActiveIndex' }],
    // Picture the tab you just left, for its hover card (as Chromium does on
    // tab-backgrounded). It survives that tab going to sleep. After the mini
    // player, as before.
    ['tab-shown', ({ tabs, prevIndex, index }) => {
        if (prevIndex !== index && prevIndex != null)
            require('./tab-hover-card').captureOnBackground(tabs.getWindowRecord(), prevIndex);
    }, { level: 'debug', scope: 'tabs', message: 'hover-card capture' }],
    // A private tab darkens the window's frame, and the caption buttons' ink with it.
    ['tab-shown', ({ tabs }) => require('./theme-runtime').paintCaption(tabs.getWindowRecord()),
        { level: 'debug', scope: 'tabs', message: 'caption ink' }],
    ['tab-closed', ({ tabs, index }) => miniPlayer.onTabClosed(tabs.getWindowRecord(), index),
        { level: 'debug', scope: 'tabs', message: 'removeTab' }],
    // A closed tab's periodic reload stops with it (its index may be reused).
    ['tab-closed', ({ tabs, index }) => tabs.autoReload?.clear(index),
        { level: 'debug', scope: 'tabs', message: 'auto-reload clear' }],
    // Focus mode belongs to a window; the page may have come out of it, or into it.
    ['tab-adopted', ({ tabs, webContents }) => {
        const windowRecord = tabs.getWindowRecord();
        if (focusMode.isActive(windowRecord))
            focusMode.applyToTab(windowRecord, webContents, webContents.getURL());
        else
            focusMode.removeGrayscale(webContents);
    }, { scope: 'tabs', message: 'focus mode on a moved tab' }],
    // A permission it is still waiting for is asked in its new window.
    ['tab-adopted', ({ tabs, index, webContents }) => require('./permission-ui').takeOverRequests(tabs.getWindowRecord(), index, webContents),
        { scope: 'tabs', message: 'permission requests of a moved tab' }],
    // Media playing in a background tab shows the mini player.
    ['media-state', ({ tabs, index, playing }) => miniPlayer.onMediaState(tabs.getWindowRecord(), index, playing),
        { level: 'debug', scope: 'tabs', message: 'mini player media state' }],
    // Focus mode's page treatments (grayscale, short-form blocks) follow every
    // load and navigation. Before Tabs' own YouTube fix, as before.
    ['page-navigated', ({ tabs, webContents, url }) => {
        const windowRecord = tabs.getWindowRecord();
        if (windowRecord)
            focusMode.applyToTab(windowRecord, webContents, url);
    }, { scope: 'tabs', message: 'focus mode apply' }],
    // Your own CSS for the site (features/site-styles.js): follows the tab's
    // documents from here on (applied at each dom-ready).
    ['page-navigated', ({ webContents }) => require('./site-styles').attach(webContents),
        { level: 'debug', scope: 'tabs', message: 'site styles attach' }],
    // "Always mute this site" (features/site-mute.js).
    ['page-navigated', ({ tabs, webContents, url }) => require('./site-mute').apply(tabs, webContents, url),
        { level: 'debug', scope: 'tabs', message: 'site mute apply' }],
    // chrome.history.onVisited fires for REAL browsing, not just for visits an
    // extension recorded through the API.
    ['history-visited', ({ url, title, spaceId }) => require('./ext-events').historyVisited(url, title, spaceId),
        { level: 'debug', scope: 'tabs', message: 'addToHistory' }],
    // …and onVisitRemoved for history YOU delete, not just an extension.
    ['history-removed', ({ allHistory, urls, spaceId }) => require('./ext-events').historyRemoved({ allHistory, urls }, spaceId),
        { scope: 'extensions', message: 'history removed' }],
    // Match the page-dialog card to the active tab (features/page-dialogs.js).
    ['page-card-changed', ({ tabs }) => require('./page-dialogs').refresh(tabs.getWindowRecord()),
        { scope: 'tabs', message: 'page dialog refresh' }],
    // Re-clamp the side panel's reserved width BEFORE the page is measured, or
    // a resize lays the page out against the previous width.
    ['layout-start', ({ tabs }) => {
        const windowRecord = tabs.getWindowRecord();
        if (windowRecord?.sidePanelOpen)
            require('./side-panel').syncWidth(windowRecord);
    }, { level: 'debug', scope: 'tabs', message: 'resizeAllTabs' }],
    // The mini player stays on the page card. It no longer polls its bounds,
    // so every page layout must reach it (sidebar, compact, peek, focus mode,
    // side panel); a window resize is covered by its own listener.
    ['page-placed', ({ tabs }) => miniPlayer.relayout(tabs.getWindowRecord()),
        { level: 'debug', scope: 'tabs', message: 'mini player relayout' }],
    // The extension side panel shares the page row, so it re-lays out once the
    // page has been placed.
    ['layout-end', ({ tabs }) => {
        const windowRecord = tabs.getWindowRecord();
        if (windowRecord?.sidePanelOpen)
            require('./side-panel').layout(windowRecord);
    }, { level: 'debug', scope: 'tabs', message: 'resizeAllTabs' }],
];
for (const [event, run, onError] of SUBSCRIBERS)
    on(event, run, onError);

module.exports = { on, emit };
