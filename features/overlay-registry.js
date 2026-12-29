'use strict';
// every overlay view a window can have. a new one has to be added here,
// otherwise it ends up behind the page and its window can't be found
function overlayViewsOf(windowRecord) {
    if (!windowRecord)
        return [];
    const tabs = windowRecord.tabs || {};
    return [
        tabs.splitDivider, ...(tabs.splitHandles || []), tabs.splitDrop,
        tabs.glanceBackdrop, tabs.glanceView, tabs.glanceBar,
        tabs.findDialog?.view,
        windowRecord.sidePanel, windowRecord.sidePanelHeader, windowRecord.menu, windowRecord.suggestions,
        windowRecord.bookmarkPrompt, windowRecord.folderDropdown, windowRecord.downloadsPanel,
        windowRecord.extensionsPanel, windowRecord.passwordPrompt, windowRecord.ctxMenu,
        windowRecord.themePanel, windowRecord.pageActions, windowRecord.permView, windowRecord.miniPlayer,
        windowRecord.siteInfoView, windowRecord.hangPrompt, windowRecord.hoverCard,
        // alert/confirm/prompt, "Leave site?" and sign-in
        windowRecord.pageDialog,
        // submenus go last so they end up above their menu
        ...(windowRecord.ctxSubs || []),
    ].filter(Boolean);
}

function isOverlayOf(windowRecord, wc) {
    return overlayViewsOf(windowRecord).some(v => {
        try { return v.webContents === wc; }
        catch { return false; }
    });
}

module.exports = { overlayViewsOf, isOverlayOf };
