/**
 * IPC handlers — the look's channels and the look popup.
 *
 * - appearance-get / appearance-accent: Halo's options for Settings and the
 *   popup (features/theme-runtime.js); appearance-changed is their broadcast.
 * - theme-panel-*: a space's look, opened from its menu (renderer/ThemePanel,
 *   built on renderer/lib/look-picker.js). This module owns the view, its
 *   bounds and its visibility.
 *
 * Mirrors the Rust build's features/looks/editor.rs.
 */
const log = require('../features/log');
const { panelBounds, withShadow, cardRect, W_MD } = require('../features/overlay-bounds');
const { createOverlayView } = require('../features/overlay-view');
const popupDismiss = require('../features/popup-dismiss');
const { signalEnter, playOutThenHide } = require('../features/overlay-anim');
const themeRuntime = require('../features/theme-runtime');

const PANEL_W = W_MD;
/* The accent row and a note; the page asks for more when its wheel opens or
   its footer shows (theme-panel-resize). */
const PANEL_H = 330;

async function ensurePanel(wd) {
    if (wd.themePanel) {
        if (wd.themePanelReady)
            await wd.themePanelReady;
        return wd.themePanel;
    }
    const view = createOverlayView(wd.window, {
        preload: 'theme-panel-preload.js',
        page: 'renderer/ThemePanel/index.html',
        shadow: true,
        hidden: true,
        webPreferences: { transparent: true },
        logTag: 'theme-panel',
    });
    wd.themePanel = view;
    /* Clicking anywhere else closes it. The panel is a WebContentsView, so a
       click outside lands in the chrome or in the page — neither of which knows
       about this panel — but focus leaves the view either way, and that is the
       one signal both paths share. */
    /* Same open-time grace as the page-actions panel and the permission prompt:
       showing and focusing a view produces focus churn, and a blur inside it
       closes the panel before the first click can land. */
    view.webContents.on('blur', () => {
        if (Date.now() - (wd.themePanelShownAt || 0) < 300)
            return;
        if (wd.themePanelOpen)
            hidePanel(wd);
    });
    wd.themePanelReady = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await wd.themePanelReady;
    return view;
}

function hidePanel(wd) {
    if (!wd?.themePanel)
        return false;
    wd.themePanelOpen = false;
    // Fade the card out (P1-6), then hide the view and restore keyboard focus —
    // otherwise the window is left with nothing focused and the next accelerator
    // beeps.
    const view = wd.themePanel;
    playOutThenHide(view, () => {
        // Back to whichever surface had the keyboard before, if the panel
        // still had it (features/focus-return.js); a click elsewhere that
        // closed it already moved it there.
        require('../features/focus-return').handBack(wd, view);
    });
    return true;
}

function register(ipcMain, { wm }) {
    /* `scope` is which theme the panel edits: a space id, or null for the
       global setting. It is handed to the page rather than inferred there —
       the panel has no idea which space you right-clicked. */
    ipcMain.handle('theme-panel-toggle', async (_e, anchor, scope = null) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        if (wd.themePanelOpen)
            return hidePanel(wd);
        // A space id (the chrome may send it as a number), or null.
        wd.themePanelScope = (typeof scope === 'string' && scope) ? scope
            : (typeof scope === 'number' ? String(scope) : null);
        wd.themePanelAnchor = anchor || null;
        try {
            const view = await ensurePanel(wd);
            view.setBounds(withShadow(panelBounds(wd.window, {
                anchor: wd.themePanelAnchor, width: PANEL_W, height: PANEL_H,
                align: 'left',
            })));
            // Raise above the active tab's view — the panel is created once and
            // otherwise sinks behind a tab added after it (CLAUDE.md invariant 4).
            try {
                wd.window.contentView.removeChildView(view);
                wd.window.contentView.addChildView(view);
            }
            catch (e) { log.debug('theme-panel', 'raise', e); }
            view.setVisible(true);
            wd.themePanelOpen = true;
            popupDismiss.arm(wd); // watch for a press outside it
            wd.themePanelShownAt = Date.now();
            try { view.webContents.send('theme-panel-scope', wd.themePanelScope); }
            catch (e) { log.debug('theme-panel', 'scope', e); }
            signalEnter(view); // P1-6 fade-in
            try { view.webContents.focus(); }
            catch (e) { log.debug('theme-panel', 'focus', e); }
            return true;
        }
        catch (err) {
            log.warn('theme-panel', 'toggle', err);
            return false;
        }
    });

    /* The panel asks what it is editing on load — the scope message is sent when
       the panel opens, and a panel reused from a previous open may already be
       past that point. */
    ipcMain.handle('theme-panel-context', (_e) => {
        for (const wd of wm.getAllWindows()) {
            if (wd.themePanel?.webContents === _e.sender)
                return { scope: wd.themePanelScope || null };
        }
        return { scope: null };
    });

    /* The wheel or the footer came or went: fit the view to the card (CSS
       px), at the same anchor. Ignored while the panel is hidden. */
    ipcMain.handle('theme-panel-resize', (_e, h) => {
        const n = Number(h);
        const height = Math.min(720, Math.max(120, Math.round(Number.isFinite(n) ? n : PANEL_H)));
        for (const wd of wm.getAllWindows()) {
            if (wd.themePanel?.webContents !== _e.sender)
                continue;
            if (!wd.themePanelOpen)
                return null;
            // Only the height changes: the panel keeps the place it opened at
            // (the native build's resize_overlay). Re-placing it for the new
            // height moved a panel opened upwards from the sidebar foot down
            // by the difference, off where the native one sits.
            try {
                const b = cardRect(wd.themePanel.getBounds());
                wd.themePanel.setBounds(withShadow({ ...b, height }));
            }
            catch (e) { log.warn('theme-panel', 'resize', e); }
            return null;
        }
        return null;
    });

    // Halo's options, what is chosen, and the mode shown.
    ipcMain.handle('appearance-get', () => themeRuntime.options());
    // A wheel colour (#rrggbb) or curated id as the two modes would wear it.
    ipcMain.handle('appearance-accent', (_e, v) => themeRuntime.accentTones(v));

    ipcMain.handle('theme-panel-close', (_e) => {
        // The request comes FROM the panel, so resolve the window by the panel's
        // own webContents rather than by the sender being the chrome.
        for (const wd of wm.getAllWindows()) {
            if (wd.themePanel?.webContents === _e.sender)
                return hidePanel(wd);
        }
        const wd = wm.getWindowByWebContents(_e.sender);
        return wd ? hidePanel(wd) : false;
    });
}

module.exports = { register, hidePanel };
