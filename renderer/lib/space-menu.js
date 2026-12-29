// a space's right-click menu and the panel for its look
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createSpaceMenu = function createSpaceMenu(ctx) {
        const { spacesUi, spaceDialog, ctxMenu, loginProfiles, folders } = ctx;
        let _lockAvailable = false;
        function openThemePanel(spaceId = null) {
            // open it at the cursor, the sidebar's edge can be far away
            let anchor = null;
            try {
                const p = ctxMenu.lastPoint();
                if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                    const x = Math.round(p.x), y = Math.round(p.y);
                    anchor = { left: x, right: x, top: y, bottom: y };
                }
                else {
                    // not opened from a menu, so put it beside the sidebar
                    const rail = document.getElementById('tab-bar')?.getBoundingClientRect();
                    if (rail) {
                        const edge = Math.round(rail.right), mid = Math.round(rail.top + 40);
                        anchor = { left: edge, right: edge, top: mid, bottom: mid };
                    }
                }
            }
            catch (e) { window.northstarLog?.debug('renderer', 'openThemePanel: ' + e); }
            try { window.themePanel?.toggle(anchor, spaceId ? String(spaceId) : null); }
            catch (e) { window.northstarLog?.debug('renderer', 'openThemePanel: ' + e); }
        }
        // used by the space name at the top and the icons at the bottom
        function spaceContextMenu(x, y, id) {
            const p = spacesUi.list().find(s => String(s.id) === String(id));
            if (!p)
                return;
            const rows = [];
            if (p.id !== spacesUi.active())
                rows.push(['Switch to this space', () => window.profiles.switch(p.id), '', { glyph: 'switch' }], ['sep']);
            rows.push(
                ['Edit space…', () => spaceDialog.edit(p.id), '', { glyph: 'edit' }],
                ['Customize look…', () => openThemePanel(p.id), '', { glyph: 'palette' }],
                ['Unload space', () => window.tab.unloadWorkspace(p.id), '', { glyph: 'unload' }],
                // not for space 1, there has to be one you can always open
                ...(_lockAvailable && String(p.id) !== '1' ? [[p.locked ? 'Stop locking space' : 'Lock space',
                    () => window.profiles.setLocked?.(p.id, !p.locked), '', { glyph: p.locked ? 'lockOpen' : 'lock' }]] : []),
                // its open tabs switch too
                ['Profile', loginProfiles.pickerRows(p.container, async (id) => {
                    await window.profiles.update(p.id, { container: id });
                    loginProfiles.refresh();
                }), '', { glyph: 'profile' }],
                ['sep'],
                // go to that space first, unless it's locked and stays that way
                ['New folder', async () => {
                    if (String(p.id) !== String(spacesUi.active())) await window.profiles.switch(p.id);
                    if (String((await window.profiles.current())?.id) === String(p.id)) folders.newInline();
                }, '', { glyph: 'folderPlus' }],
                ['New space…', () => spaceDialog.create(), '', { glyph: 'spaces' }],
                ...(spacesUi.list().length > 1 && String(p.id) !== '1' ? [['sep'], ['Delete space', [
                    [`Delete “${p.name}” and its data`, () => window.profiles.remove(p.id), 'danger'],
                ], '', { glyph: 'trash' }]] : []),
            );
            ctxMenu.open(x, y, rows);
        }
        function init() {
            try { window.profiles.lockAvailable?.().then((v) => { _lockAvailable = !!v; }).catch(() => { }); }
            catch (e) { window.northstarLog?.debug('renderer', 'lock available: ' + e); }
        }
        return { init, open: spaceContextMenu, openThemePanel };
    };
})(window);
