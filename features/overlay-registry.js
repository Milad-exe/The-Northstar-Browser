'use strict';
/**
 * The overlay views a window can have — in ONE place.
 *
 * Every menu, panel, prompt and floating control is its own WebContentsView
 * layered over the page (chrome DOM cannot paint on a native page view). Two
 * functions have to know the full set:
 *
 *   - Tabs.raiseFloatingViews() lifts them back above the tab views whenever a
 *     tab is created or shown, or they sink behind the page.
 *   - WindowManager.getWindowByWebContents() resolves which window a view
 *     belongs to, so its IPC and permission prompts land in the right place.
 *
 * These lists used to be maintained by hand in both functions, and drifted: an
 * overlay added to one but not the other either sank behind the page or could
 * not resolve its window — the single most common bug in this codebase
 * (CLAUDE.md invariant 4). Declaring the set once, here, makes that class of
 * bug impossible: a new overlay is added in this file and is automatically in
 * both.
 *
 * A new overlay is built with features/overlay-view.js (createOverlayView) and
 * stored under a field listed here.
 *
 * `windowRecord` is a windowRecord record. Tab-owned transient overlays (split, glance) live
 * on windowRecord.tabs; the persistent panels live on windowRecord directly.
 */
function overlayViewsOf(windowRecord) {
    if (!windowRecord)
        return [];
    const tabs = windowRecord.tabs || {};
    return [
        // Tab-owned, transient: split view furniture and the glance preview.
        tabs.splitDivider, ...(tabs.splitHandles || []), tabs.splitDrop,
        tabs.glanceBackdrop, tabs.glanceView, tabs.glanceBar,
        // Find in page, scoped to the tab it was opened on.
        tabs.findDialog?.view,
        // Window-owned panels, created lazily and kept.
        windowRecord.sidePanel, windowRecord.sidePanelHeader, windowRecord.menu, windowRecord.suggestions,
        windowRecord.bookmarkPrompt, windowRecord.folderDropdown, windowRecord.downloadsPanel,
        windowRecord.extensionsPanel, windowRecord.passwordPrompt, windowRecord.ctxMenu,
        windowRecord.themePanel, windowRecord.pageActions, windowRecord.permView, windowRecord.miniPlayer,
        windowRecord.siteInfoView, windowRecord.hangPrompt, windowRecord.hoverCard,
        // A page's alert/confirm/prompt, "Leave site?" and sign-in card.
        windowRecord.pageDialog,
        // A context menu's submenu levels (ipc/ctxmenu.js), each its own view.
        // Last, so a raise keeps them above the menu they open from.
        ...(windowRecord.ctxSubs || []),
    ].filter(Boolean);
}

/** Does `wc` belong to one of `windowRecord`'s overlay views? */
function isOverlayOf(windowRecord, wc) {
    return overlayViewsOf(windowRecord).some(v => {
        try { return v.webContents === wc; }
        catch { return false; }
    });
}

module.exports = { overlayViewsOf, isOverlayOf };
