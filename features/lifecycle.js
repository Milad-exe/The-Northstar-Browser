'use strict';
// what other features do when a tab is shown, closed, navigates or moves
// Tabs calls emit(), the reactions are in SUBSCRIBERS below
// they run synchronously in list order, and one failing doesn't stop the rest
// // tab-shown { tabs, prevIndex, index }
// tab-closed { tabs, index }
// tab-adopted { tabs, index, webContents }: came from another window, still running
// media-state { tabs, index, playing }
// page-navigated { tabs, webContents, url }
// history-visited { url, title, spaceId }
// history-removed { allHistory, urls, spaceId }
// page-card-changed { tabs }
// layout-start, page-placed, layout-end { tabs }: before, during and after resizeAllTabs
const log = require('./log');
const focusMode = require('./focus-mode');
const miniPlayer = require('./mini-player');

const handlers = new Map(); // event -> [{ run, level, scope, message }]

// level, scope and message are for logging a failure
function on(event, run, { level = 'warn', scope = 'lifecycle', message = event } = {}) {
    if (!handlers.has(event))
        handlers.set(event, []);
    handlers.get(event).push({ run, level, scope, message });
}

function emit(event, payload) {
    for (const h of handlers.get(event) || []) {
        try { h.run(payload); }
        catch (e) { log[h.level](h.scope, h.message, e); }
    }
}

const SUBSCRIBERS = [
    // hide on the media tab, show when leaving one that's still playing
    ['tab-shown', ({ tabs, prevIndex, index }) => miniPlayer.onTabSwitch(tabs.getWindowRecord(), prevIndex, index),
        { level: 'debug', scope: 'tabs', message: 'prevActiveIndex' }],
    // picture of the tab you left, for its hover card. has to run after the mini player
    ['tab-shown', ({ tabs, prevIndex, index }) => {
        if (prevIndex !== index && prevIndex != null)
            require('./tab-hover-card').captureOnBackground(tabs.getWindowRecord(), prevIndex);
    }, { level: 'debug', scope: 'tabs', message: 'hover-card capture' }],
    // private tabs have a darker frame, so the caption buttons need repainting
    ['tab-shown', ({ tabs }) => require('./theme-runtime').paintCaption(tabs.getWindowRecord()),
        { level: 'debug', scope: 'tabs', message: 'caption ink' }],
    ['tab-closed', ({ tabs, index }) => miniPlayer.onTabClosed(tabs.getWindowRecord(), index),
        { level: 'debug', scope: 'tabs', message: 'removeTab' }],
    // the index can be reused
    ['tab-closed', ({ tabs, index }) => tabs.autoReload?.clear(index),
        { level: 'debug', scope: 'tabs', message: 'auto-reload clear' }],
    // focus mode is per window, so the page may have moved into it or out of it
    ['tab-adopted', ({ tabs, webContents }) => {
        const windowRecord = tabs.getWindowRecord();
        if (focusMode.isActive(windowRecord))
            focusMode.applyToTab(windowRecord, webContents, webContents.getURL());
        else
            focusMode.removeGrayscale(webContents);
    }, { scope: 'tabs', message: 'focus mode on a moved tab' }],
    // a permission it was waiting on gets asked in the new window
    ['tab-adopted', ({ tabs, index, webContents }) => require('./permission-ui').takeOverRequests(tabs.getWindowRecord(), index, webContents),
        { scope: 'tabs', message: 'permission requests of a moved tab' }],
    ['media-state', ({ tabs, index, playing }) => miniPlayer.onMediaState(tabs.getWindowRecord(), index, playing),
        { level: 'debug', scope: 'tabs', message: 'mini player media state' }],
    // has to run before Tabs' own YouTube fix
    ['page-navigated', ({ tabs, webContents, url }) => {
        const windowRecord = tabs.getWindowRecord();
        if (windowRecord)
            focusMode.applyToTab(windowRecord, webContents, url);
    }, { scope: 'tabs', message: 'focus mode apply' }],
    // custom CSS per site
    ['page-navigated', ({ webContents }) => require('./site-styles').attach(webContents),
        { level: 'debug', scope: 'tabs', message: 'site styles attach' }],
    ['page-navigated', ({ tabs, webContents, url }) => require('./site-mute').apply(tabs, webContents, url),
        { level: 'debug', scope: 'tabs', message: 'site mute apply' }],
    // so extensions hear about real visits too
    ['history-visited', ({ url, title, spaceId }) => require('./ext-events').historyVisited(url, title, spaceId),
        { level: 'debug', scope: 'tabs', message: 'addToHistory' }],
    ['history-removed', ({ allHistory, urls, spaceId }) => require('./ext-events').historyRemoved({ allHistory, urls }, spaceId),
        { scope: 'extensions', message: 'history removed' }],
    ['page-card-changed', ({ tabs }) => require('./page-dialogs').refresh(tabs.getWindowRecord()),
        { scope: 'tabs', message: 'page dialog refresh' }],
    // before the page gets measured, or it uses the old panel width
    ['layout-start', ({ tabs }) => {
        const windowRecord = tabs.getWindowRecord();
        if (windowRecord?.sidePanelOpen)
            require('./side-panel').syncWidth(windowRecord);
    }, { level: 'debug', scope: 'tabs', message: 'resizeAllTabs' }],
    // it doesn't poll its position, so every layout change has to reach it
    // window resizes have their own listener
    ['page-placed', ({ tabs }) => miniPlayer.relayout(tabs.getWindowRecord()),
        { level: 'debug', scope: 'tabs', message: 'mini player relayout' }],
    // shares the row with the page, so it goes last
    ['layout-end', ({ tabs }) => {
        const windowRecord = tabs.getWindowRecord();
        if (windowRecord?.sidePanelOpen)
            require('./side-panel').layout(windowRecord);
    }, { level: 'debug', scope: 'tabs', message: 'resizeAllTabs' }],
];
for (const [event, run, onError] of SUBSCRIBERS)
    on(event, run, onError);

module.exports = { on, emit };
