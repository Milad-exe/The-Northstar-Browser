'use strict';
/**
 * A pop-up panel: a card in its own view over the page (the app menu,
 * downloads, site information, a prompt …), from asking for it to closing it.
 *
 * Each panel used to do this by hand, and no two did all of it: some never
 * took the keyboard (so Escape did nothing), some never gave it back, some
 * reopened on the press meant to close them, and one whose page crashed stayed
 * blank until the window was reopened. A panel now says what it is — its page,
 * size and anchor — and the rules are here:
 *
 *   - One you ask for takes the keyboard, and closes when it loses it. One that
 *     comes by itself (`unasked`) takes nothing you were typing, and an
 *     immediate press can't close it: you had not seen it yet.
 *   - A press anywhere else closes it, also while its page is still loading.
 *     A press on its own button is that button's click: it closes, not reopens.
 *   - The keyboard goes back to whatever had it (features/focus-return.js).
 *   - A page takes the keyboard when it loads or redirects (the engine), and the
 *     chrome hands it the keyboard just after a press in the toolbar. That is
 *     not you leaving, so the panel takes it back — unless it is `aboutPage`.
 *
 * The view sits in `windowRecord[field]`, which must be listed in overlay-registry.js
 * (invariant 4).
 */
const { cardTop, panelBounds, withShadow, cardRect, SHELL_PAD } = require('./overlay-bounds');
const { createOverlayView, destroyOverlayView } = require('./overlay-view');
const { signalEnter } = require('./overlay-anim');
const focusReturn = require('./focus-return');
const popupDismiss = require('./popup-dismiss');
const log = require('./log');

// Showing and focusing a view makes the keyboard come and go for a moment; what
// it lost inside this time is looked at again when the time is up.
const SETTLE_MS = 300;
// A press on the panel's own button takes the keyboard just BEFORE it is seen.
const PRESS_LAG_MS = 30;
// An unasked panel can't be pressed away sooner than you can have seen it.
const UNSEEN_MS = 250;
// A page takes the keyboard within this long of starting to load.
const PAGE_LOAD_MS = 1500;

const isAlive = (view) => {
    try { return !!view && !view.webContents.isDestroyed() && !view.webContents.isCrashed(); }
    catch { return false; }
};

/**
 * @param {object} spec
 *   name, field      its name in logs, and where its view sits on the window
 *   preload, page    its files (createOverlayView)
 *   width, height    the card's size; the page may ask for more (resize)
 *   align            which of its edges follows the anchor (panelBounds)
 *   fresh            its page is made for each opening, not kept for the next
 *   unasked          it comes by itself; `keys: true` if it takes the keyboard
 *   stays            leaving it is not an answer: only a press on the page is
 *   aboutPage        it describes the page, so it closes when the page goes
 *   also(windowRecord)         views that count as inside it (a menu it opened)
 *   onClose(windowRecord)      it closed, however that happened
 *   onDismiss(windowRecord)    you left it. Closes it, unless the panel does more itself
 */
function definePanel(spec) {
    const { name, field, fresh = false, unasked = false, stays = false } = spec;
    const states = new WeakMap(); // window record → this panel's state in it
    const stateOf = (windowRecord) => {
        if (!states.has(windowRecord))
            states.set(windowRecord, { open: false, turn: 0, anchor: null, ready: null, unwatch: null });
        return states.get(windowRecord);
    };
    /** Asked for and not closed since (its page may still be loading). */
    const isOpen = (windowRecord) => !!windowRecord && !!states.get(windowRecord)?.open;

    /** Its view, made if there is none; `ready` once its page can hear. */
    function viewOf(windowRecord, bounds) {
        const state = stateOf(windowRecord);
        if (!isAlive(windowRecord[field])) {
            drop(windowRecord);
            const view = createOverlayView(windowRecord.window, {
                preload: spec.preload, page: spec.page, webPreferences: spec.webPreferences,
                shadow: true, hidden: !fresh, bounds, logTag: name,
            });
            windowRecord[field] = view;
            const wc = view.webContents;
            state.ready = new Promise((done) => {
                for (const ev of ['did-finish-load', 'destroyed', 'render-process-gone'])
                    wc.once(ev, () => done());
            });
            wc.on('blur', () => onFocusLost(windowRecord, view));
            // The engine gives a new view the keyboard; one that came by itself
            // must not take it from what you are typing. (Not from inside the
            // event: handed back there, it does not stick.)
            wc.on('focus', () => setImmediate(() => {
                if (state.open && state.unasked && !state.shownAt && isAlive(view) && wc.isFocused())
                    focusReturn.handBack(windowRecord, view);
            }));
            wc.on('render-process-gone', (_e, details) => {
                if (windowRecord[field] !== view)
                    return;
                log.warn(name, `its page ended (${details?.reason}); the next opening makes a new one`);
                dismiss(windowRecord);
                drop(windowRecord);
            });
        }
        return windowRecord[field];
    }
    function drop(windowRecord) {
        const view = windowRecord[field];
        windowRecord[field] = null;
        destroyOverlayView(windowRecord.window, view, name);
    }

    function onFocusLost(windowRecord, view) {
        const state = stateOf(windowRecord), { turn } = state, at = Date.now();
        if (!state.open || !state.shownAt || stays)
            return; // (while it loads, only a press closes it)
        setTimeout(() => {
            try {
                if (state.turn !== turn || !isAlive(view) || view.webContents.isFocused())
                    return;
                if (state.ownPress >= at - PRESS_LAG_MS || spec.extraViews?.(windowRecord).length)
                    return; // its button's click decides; or a menu of its own has them
                // Taken by the page without a press in it (that would have closed it).
                const settling = at < state.shownAt + SETTLE_MS;
                const loaded = !spec.aboutPage && state.pageLoadedAt >= at - PAGE_LOAD_MS;
                if ((settling || loaded) && state.page && !state.page.isDestroyed() && state.page.isFocused())
                    view.webContents.focus();
                else
                    dismiss(windowRecord);
            }
            catch (e) { log.debug(name, 'lost the keyboard', e); }
        }, Math.max(PRESS_LAG_MS, state.shownAt + SETTLE_MS - at));
    }
    /** Notice when the page underneath starts loading something. */
    function watchPage(windowRecord) {
        const state = stateOf(windowRecord), page = focusReturn.activePageWc(windowRecord);
        state.pageLoadedAt = 0;
        state.page = page;
        const onLoad = (_e, _url, inPlace, isMain) => {
            if (inPlace || !isMain)
                return;
            state.pageLoadedAt = Date.now();
            if (spec.aboutPage)
                dismiss(windowRecord);
        };
        page?.on('did-start-navigation', onLoad);
        state.unwatch = () => { if (page && !page.isDestroyed()) page.removeListener('did-start-navigation', onLoad); };
    }

    const place = (windowRecord, height) => withShadow(panelBounds(windowRecord.window, {
        anchor: stateOf(windowRecord).anchor, align: spec.align, width: spec.width, height,
    }));

    /**
     * Open it. `show(webContents)` sends its page what to draw, just before it
     * is seen. True once it is up; false if it was closed while loading.
     */
    async function open(windowRecord, { anchor = null, height = spec.height, keys = spec.keys ?? !unasked, show } = {}) {
        if (!windowRecord?.window || windowRecord.window.isDestroyed())
            return false;
        const state = stateOf(windowRecord);
        if (fresh && state.open)
            close(windowRecord);
        const wasUp = state.open && state.shownAt > 0;
        const turn = ++state.turn;
        state.unwatch?.();
        Object.assign(state, { open: true, anchor, unasked: unasked || !keys, ownPress: 0, shownAt: 0 });
        try {
            const bounds = place(windowRecord, height);
            const view = viewOf(windowRecord, bounds);
            watchPage(windowRecord);
            if (!state.unasked)
                popupDismiss.dismissAll(windowRecord, { except: name }); // one at a time
            popupDismiss.arm(windowRecord); // a press elsewhere closes it, from now on
            await state.ready;
            if (state.turn !== turn || windowRecord.window.isDestroyed())
                return false;
            if (!isAlive(view))
                throw new Error('its page did not load');
            view.setBounds(fresh ? view.getBounds() : bounds); // a fresh page may have asked for its size
            raise(windowRecord);
            show?.(view.webContents);
            state.shownAt = Date.now();
            view.setVisible(true);
            if (!wasUp)
                signalEnter(view);
            if (keys)
                view.webContents.focus();
            return true;
        }
        catch (e) {
            log.warn(name, 'could not open', e);
            if (state.turn === turn)
                close(windowRecord);
            return false;
        }
    }

    /** Close it. The keyboard goes back to what had it, or `to: 'page'`.
     *  `keepPage` leaves its page running and returns the view, off screen: the
     *  caller ends it (destroyOverlayView), then hands the keyboard back. */
    function close(windowRecord, { to = '', keepPage = false } = {}) {
        if (!isOpen(windowRecord))
            return false;
        const state = stateOf(windowRecord), view = windowRecord[field];
        state.open = false;
        state.turn++;
        state.unwatch?.();
        state.unwatch = null;
        const focusedId = focusReturn.webContentsIdOf(view);
        try {
            if (keepPage) {
                windowRecord[field] = null;
                windowRecord.window.contentView.removeChildView(view);
            }
            else if (fresh)
                drop(windowRecord);
            else
                view?.setVisible(false);
            spec.onClose?.(windowRecord);
        }
        catch (e) { log.warn(name, 'close', e); }
        if (keepPage)
            return view;
        if (to === 'page')
            focusReturn.refocusPage(windowRecord);
        else
            focusReturn.handBack(windowRecord, focusedId);
        return true;
    }
    /** You left it: pressed elsewhere, went to another tab or app. */
    const dismiss = (windowRecord) => { if (isOpen(windowRecord)) (spec.onDismiss || close)(windowRecord); };

    /** Its button (or key): open it, or close it if it is up. */
    async function toggle(windowRecord, options) {
        if (!isOpen(windowRecord))
            return open(windowRecord, options);
        close(windowRecord);
        return false;
    }

    /** Its page measured itself. `stay` keeps its corner where it is, sliding
     *  up only as far as the window needs, instead of placing it again. */
    function resize(windowRecord, { height, width = spec.width, stay = false }) {
        if (!isOpen(windowRecord) || !isAlive(windowRecord[field]) || !Number.isFinite(height))
            return false;
        let bounds = place(windowRecord, height);
        if (stay) {
            const card = cardRect(windowRecord[field].getBounds()), win = windowRecord.window.getContentBounds();
            const h = Math.min(height, win.height - cardTop() - SHELL_PAD);
            bounds = withShadow({
                x: Math.max(SHELL_PAD, Math.min(card.x, win.width - SHELL_PAD - width)),
                y: Math.max(cardTop(), Math.min(card.y, win.height - SHELL_PAD - h)),
                width, height: h,
            });
        }
        windowRecord[field].setBounds(bounds);
        return true;
    }

    /** Above the page: a tab made after it would otherwise cover it. */
    function raise(windowRecord) {
        const all = windowRecord.window.contentView, view = windowRecord[field];
        if (!view || all.children.at(-1) === view)
            return;
        all.removeChildView(view);
        all.addChildView(view);
    }

    /** Tell its page something, if it has one. */
    function send(windowRecord, channel, data) {
        if (!isAlive(windowRecord?.[field]))
            return;
        try { windowRecord[field].webContents.send(channel, data); }
        catch (e) { log.debug(name, channel, e); }
    }

    popupDismiss.add({
        name,
        isOpen,
        view: (windowRecord) => windowRecord[field],
        extraViews: spec.extraViews,
        // Not one that stays: a press in the toolbar is no answer to it.
        anchor: stays ? undefined : (windowRecord) => stateOf(windowRecord).anchor,
        onOwnPress: (windowRecord) => { stateOf(windowRecord).ownPress = Date.now(); },
        tooSoon: (windowRecord) => { const state = stateOf(windowRecord); return state.unasked && Date.now() - (state.shownAt || Date.now()) < UNSEEN_MS; },
        keepOnBlur: stays,
        close: dismiss,
    });
    return { open, toggle, close, isOpen, resize, raise, send };
}

module.exports = { definePanel };
