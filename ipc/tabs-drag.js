/**
 * IPC handlers — tab drag and drop across windows.
 *
 * Covers: tracking a dragged tab over other windows, resolving the drop (move
 * into another window's strip or page card, split this window, or tear off into
 * a new window) and the window under a point. The moving itself, and its rules,
 * is features/tab-move.js.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const { canMove, moveTab, tearOff } = require('../features/tab-move');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager, BrowserWindow, screen }) {
    const { windowOf } = senderLookup(windowManager);
    // Chromium reports screenX/screenY as (0,0) on `dragend` when the drop lands
    // outside the window — which is exactly the tear-off case. Read the real OS
    // cursor position in the main process instead; fall back to the passed coords.
    const dropPoint = (screenX, screenY) => {
        try {
            const p = screen && screen.getCursorScreenPoint && screen.getCursorScreenPoint();
            if (p && Number.isFinite(p.x) && Number.isFinite(p.y) && (p.x || p.y))
                return p;
        }
        catch (e) { log.debug('tabs', 'dropPoint', e); }
        return { x: screenX || 0, y: screenY || 0 };
    };
    /* Tear a tab off into its own window at screen point `p`, the way Chrome
       does: the new window is the size of the one it left, its title bar sits
       under the cursor, and it is kept wholly on the display it was dropped
       on. */
    const tearOffAt = (src, tabIndex, p) => {
        const nb = (() => {
            try { return src.window.isMaximized() || src.window.isFullScreen() ? src.window.getNormalBounds() : src.window.getBounds(); }
            catch { return { width: 1200, height: 800 }; }
        })();
        const wa = (() => {
            try { return screen.getDisplayNearestPoint(p).workArea; }
            catch { return { x: 0, y: 0, width: 1920, height: 1080 }; }
        })();
        const width = Math.min(nb.width, wa.width), height = Math.min(nb.height, wa.height);
        const x = Math.max(wa.x, Math.min(Math.round(p.x - 140), wa.x + wa.width - width));
        const y = Math.max(wa.y, Math.min(Math.round(p.y - 20), wa.y + wa.height - height));
        return tearOff(windowManager, src, tabIndex, { x, y, width, height });
    };
    // ── Tab drag / drop across windows ───────────────────────────────────────
    ipcMain.handle('get-this-window-id', (_e) => {
        const windowRecord = windowOf(_e);
        return windowRecord ? windowRecord.id : null;
    });
    // ── Tab drag (nothing moves until RELEASE) ────────────────
    // While a tab is dragged outside its strip, the main process only tracks
    // the cursor: it raises the window under the pointer (so the user can see
    // the drop target) and highlights that window's strip. The actual move /
    // detach happens on drop. Escape in the renderer aborts everything.
    const MERGE_STRIP_H = 48; // top region of a window that counts as its tab strip
    let dragTrack = null; // { timer, raisedId, hoverTarget }
    let lastRaisedId = null; // kept for get-window-at-point tie-breaking
    const windowAtCursor = (p, excludeId) => {
        const matches = windowManager.getAllWindows().filter(w => {
            if (w.id === excludeId || w.window.isDestroyed() || w.window.isMinimized())
                return false;
            const b = w.window.getBounds();
            return p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
        });
        // getAllWindows() is creation order, not z-order. When windows overlap,
        // prefer the one we raised under the cursor — it's the one the user sees.
        return matches.find(w => w.id === lastRaisedId) || matches[0] || null;
    };
    // Which edge of a window's page card a screen point falls in — the same
    // thirds rule the drop sheet paints with (EDGE in renderer/SplitDrop/drop.js).
    // null = the middle, i.e. no split.
    const DROP_EDGE = 0.32;
    const cardPointIn = (windowRecord, p) => {
        try {
            const cb = windowRecord.window.getContentBounds();
            const card = windowRecord.tabs.getTabBounds();
            const x = p.x - cb.x - card.x, y = p.y - cb.y - card.y;
            if (x < 0 || y < 0 || x > card.width || y > card.height)
                return null;
            return { fx: x / Math.max(1, card.width), fy: y / Math.max(1, card.height) };
        }
        catch {
            return null;
        }
    };
    const edgeZone = (f) => {
        if (!f)
            return null;
        const d = { left: f.fx, right: 1 - f.fx, top: f.fy, bottom: 1 - f.fy };
        let best = 'left';
        for (const k of Object.keys(d))
            if (d[k] < d[best])
                best = k;
        return d[best] <= DROP_EDGE ? best : null;
    };
    const setMergeHover = (windowRecord, on) => {
        try {
            if (windowRecord && !windowRecord.window.isDestroyed())
                windowRecord.window.webContents.send('tab-merge-hover', !!on);
        }
        catch (e) { log.debug('tabs', 'setMergeHover', e); }
    };
    const stopDragTrack = () => {
        if (!dragTrack)
            return;
        clearInterval(dragTrack.timer);
        if (dragTrack.hoverTarget)
            setMergeHover(dragTrack.hoverTarget, false);
        if (dragTrack.cardTarget)
            try { dragTrack.cardTarget.tabs.hideSplitDrop(); } catch (e) { log.debug('tabs', 'stopDragTrack', e); }
        dragTrack = null;
    };
    ipcMain.on('tab-drag-track', (_e, on, tabIndex) => {
        const senderRecord = windowOf(_e);
        if (!on) {
            stopDragTrack();
            senderRecord?.tabs?.hideSplitDrop();
            return;
        }
        // Catch the drag the moment it leaves the strip for the page card: the
        // page is a native view, so only an overlay of our own can see it there.
        try { senderRecord?.tabs?.showSplitDrop(Number(tabIndex)); }
        catch (e) { log.debug('tabs', 'tab-drag-track', e); }
        if (dragTrack)
            return;
        const sourceRecord = senderRecord;
        dragTrack = { raisedId: null, hoverTarget: null, timer: setInterval(() => {
                try {
                    const p = screen.getCursorScreenPoint();
                    const over = windowAtCursor(p);
                    const overId = over ? over.id : null;
                    if (overId !== null && overId !== dragTrack.raisedId) {
                        dragTrack.raisedId = overId;
                        lastRaisedId = overId;
                        over.window.moveTop();
                        // Source window stays on top so its dragged-tab ghost is visible.
                        try {
                            if (sourceRecord && !sourceRecord.window.isDestroyed())
                                sourceRecord.window.moveTop();
                        }
                        catch (e) { log.debug('tabs', 'tab-drag-track', e); }
                    }
                    // Highlight the strip we'd drop into (other windows only,
                    // and only one that would take the tab).
                    const takes = canMove(sourceRecord, over);
                    const overStrip = takes && p.y <= over.window.getBounds().y + MERGE_STRIP_H;
                    const hoverTarget = overStrip ? over : null;
                    if (hoverTarget !== dragTrack.hoverTarget) {
                        if (dragTrack.hoverTarget)
                            setMergeHover(dragTrack.hoverTarget, false);
                        if (hoverTarget)
                            setMergeHover(hoverTarget, true);
                        dragTrack.hoverTarget = hoverTarget;
                    }
                    // Over ANOTHER window's page card: that window's sheet can't
                    // see the pointer (the drag belongs to the source window), so
                    // drive its highlight from this poll instead.
                    const f = (takes && !overStrip) ? cardPointIn(over, p) : null;
                    const cardTarget = f ? over : null;
                    if (dragTrack.cardTarget && dragTrack.cardTarget !== cardTarget)
                        try { dragTrack.cardTarget.tabs.hideSplitDrop(); } catch (e) { log.debug('tabs', 'f', e); }
                    dragTrack.cardTarget = cardTarget;
                    if (cardTarget)
                        try { cardTarget.tabs.hintSplitDrop(edgeZone(f)); } catch (e) { log.debug('tabs', 'f', e); }
                }
                catch (e) { log.debug('tabs', 'f', e); }
            }, 60) };
    });
    // Resolve a drop that ended OUTSIDE the source strip. Returns what happened.
    ipcMain.handle('tab-drag-drop', async (_e, tabIndex) => {
        // The strip highlighted during the drag is the drop target the user
        // saw — prefer it over recomputing from scratch (which can pick a
        // different window when several overlap).
        const hovered = (dragTrack && dragTrack.hoverTarget && !dragTrack.hoverTarget.window.isDestroyed())
            ? dragTrack.hoverTarget : null;
        stopDragTrack();
        const src = windowOf(_e);
        src?.tabs?.hideSplitDrop();
        if (!src)
            return 'none';
        try {
            const p = screen.getCursorScreenPoint();
            const target = hovered || windowAtCursor(p);
            // Private onto normal, or normal onto private: the tab stays put.
            if (target && target.id !== src.id && !canMove(src, target))
                return 'none';
            // ── Drop on ANOTHER window's tab strip → move the tab there ──────
            const onStrip = hovered ? true
                : (target && p.y <= target.window.getBounds().y + MERGE_STRIP_H);
            if (target && target.id !== src.id && onStrip) {
                // Ask the target chrome where the cursor lands in its strip so
                // the tab is inserted AT the drop position.
                let insertAfter = null;
                try {
                    const tb = target.window.getBounds();
                    insertAfter = await target.window.webContents.executeJavaScript(`window.__tabDropIndex ? window.__tabDropIndex(${Math.round(p.x - tb.x)}) : null`, true);
                }
                catch (e) { log.debug('tabs', 'hovered', e); }
                setMergeHover(target, false);
                return moveTab(windowManager, src, tabIndex, target, { after: Number.isInteger(insertAfter) ? insertAfter : null }) ? 'moved' : 'none';
            }
            // ── Drop on THIS window's own page card → split ──────────────────
            // Normally the drop sheet over the card reports that release itself;
            // this is the fallback for when the chrome sees it instead (event
            // routing between the chrome and the native page views is the
            // platform's call). The timestamp keeps the two from both firing.
            if (target && target.id === src.id && Date.now() - (src.tabs._splitDropAt || 0) > 400) {
                const f = cardPointIn(src, p);
                if (f) {
                    src.tabs.hideSplitDrop();
                    src.tabs.splitDropped(tabIndex, edgeZone(f));
                    return 'split';
                }
            }
            // ── Drop on ANOTHER window's page card → move the tab there ──────
            // Dropped on an edge it splits against that window's current page,
            // dropped in the middle it just joins as a tab. (The release is
            // delivered to the source window — a drag keeps its origin window —
            // so this side resolves it; the target only showed the hint sheet.)
            if (target && target.id !== src.id) {
                const f = cardPointIn(target, p);
                if (f) {
                    target.tabs.hideSplitDrop();
                    setMergeHover(target, false);
                    return moveTab(windowManager, src, tabIndex, target, { zone: edgeZone(f) }) ? 'moved' : 'none';
                }
            }
            // ── Drop anywhere else → detach into its own window ──────────────
            if (src.tabs.records.size <= 1) {
                // Only tab: the "detached window" is just the source window moved.
                const b = src.window.getBounds();
                src.window.setBounds({ x: Math.round(p.x - 140), y: Math.round(p.y - 20), width: b.width, height: b.height });
                try {
                    src.window.focus();
                }
                catch (e) { log.debug('tabs', 'hovered', e); }
                return 'window-moved';
            }
            return tearOffAt(src, tabIndex, p) ? 'detached' : 'none';
        }
        catch (err) {
            console.error('tab-drag-drop:', err);
            return 'none';
        }
    });
    ipcMain.handle('get-window-at-point', (_e, screenX, screenY) => {
        const { x, y } = dropPoint(screenX, screenY);
        const matches = windowManager.getAllWindows().filter(w => {
            const b = w.window.getBounds();
            return x >= b.x && x <= b.x + b.width &&
                y >= b.y && y <= b.y + b.height;
        });
        if (!matches.length)
            return null;
        if (matches.length === 1)
            return { id: matches[0].id };
        // Multiple overlapping windows. getAllWindows() is CREATION order, not
        // z-order, so it can't tell which window is visually on top. But during
        // a tab drag we raised the window under the cursor (moveTop) — that one
        // is the topmost and is the drop target the user is looking at.
        const raised = matches.find(w => w.id === lastRaisedId);
        if (raised && !raised.window.isDestroyed() && raised.window.isVisible()) {
            return { id: raised.id };
        }
        const focusedBw = BrowserWindow.getFocusedWindow();
        const focused = focusedBw && matches.find(w => w.window === focusedBw);
        if (focused)
            return { id: focused.id };
        for (let i = BrowserWindow.getAllWindows().length - 1; i >= 0; i--) {
            const bw = BrowserWindow.getAllWindows()[i];
            const match = matches.find(w => w.window === bw);
            if (match && bw.isVisible() && !bw.isMinimized())
                return { id: match.id };
        }
        return { id: matches[0].id };
    });
    ipcMain.handle('detach-to-new-window', async (_e, tabIndex, screenX, screenY) => {
        const src = windowOf(_e);
        if (!src)
            return false;
        try {
            return !!tearOffAt(src, tabIndex, dropPoint(screenX, screenY));
        }
        catch (err) {
            console.error('detach-to-new-window:', err);
            return false;
        }
    });
}

module.exports = { register };
