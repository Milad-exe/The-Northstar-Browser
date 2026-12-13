'use strict';
/**
 * Overlay enter/exit coordination (P1-6) — the main-process half.
 *
 * Overlays are separate WebContentsViews; setVisible() is instant, so the fade
 * lives in the overlay's own page (renderer/lib/surface-anim.js). This pairs
 * with it: signalEnter() tells a just-shown page to fade in (--dur-panel,
 * opacity only); playOutThenHide() hides at once, as the native build does.
 */
const log = require('./log');

function signalEnter(view) {
    try { view.webContents.send('overlay:enter'); }
    catch (e) { log.debug('overlay-anim', 'signalEnter', e); }
}

/* Hide a panel AT ONCE, as the native build does (no close fade; only the
   entrance fades, in the page — renderer/lib/surface-anim.js). Kept as
   "play out then hide" so callers did not change; `onHidden` runs right after
   the view is hidden. Returns cancel() — a no-op now, kept for callers that
   stop a pending hide when a panel is re-shown. */
function playOutThenHide(view, onHidden) {
    try { view.setVisible(false); }
    catch (e) { log.debug('overlay-anim', 'hide', e); }
    if (onHidden) {
        try { onHidden(); }
        catch (e) { log.warn('overlay-anim', 'onHidden', e); }
    }
    return () => {};
}

module.exports = { signalEnter, playOutThenHide };
