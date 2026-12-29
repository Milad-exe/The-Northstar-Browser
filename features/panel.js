'use strict';
// a panel over the page: menu, downloads, site info, prompts etc.
// - opening one gives it the keyboard, losing the keyboard closes it, and it goes back after
// - `unasked` ones don't take the keyboard, and can't be clicked away before you could see them
// - clicking anywhere else closes it, clicking its own button closes it instead of reopening
// - page loads and toolbar clicks steal the focus, that doesn't count as leaving
// (unless it's `aboutPage`)
// the view goes in windowRecord[field], which has to be in overlay-registry.js
const { cardTop, panelBounds, withShadow, cardRect, SHELL_PAD } = require('./overlay-bounds');
const { createOverlayView, destroyOverlayView } = require('./overlay-view');
const { signalEnter } = require('./overlay-anim');
const focusReturn = require('./focus-return');
const popupDismiss = require('./popup-dismiss');
const log = require('./log');

// focus jumps around while a view is being shown, so check again after this
const SETTLE_MS = 300;
// clicking the panel's own button takes the focus slightly before we see the click
const PRESS_LAG_MS = 30;
// ignore clicks this soon after an unasked one shows up
const UNSEEN_MS = 250;
// a page can grab the focus for this long after it starts loading
const PAGE_LOAD_MS = 1500;

const isAlive = (view) => {
    try { return !!view && !view.webContents.isDestroyed() && !view.webContents.isCrashed(); }
    catch { return false; }
};

// name: for the log
// field: where the view goes on the window record
// preload, page: passed to createOverlayView
// width, height: of the card, the page can ask for more with resize()
// align: which edge follows the anchor
// fresh: new page every time it opens
// unasked: opens by itself, add `keys: true` if it should take the keyboard
// stays: only a click on the page closes it
// aboutPage: closes when the page navigates
// extraViews(windowRecord): views that count as part of it, e.g. a menu it opened
// onClose(windowRecord): it closed, for any reason
// onDismiss(windowRecord): the user left it, closes it by default
function definePanel(spec) {
    const { name, field, fresh = false, unasked = false, stays = false } = spec;
    const states = new WeakMap(); // window record -> state
    const stateOf = (windowRecord) => {
        if (!states.has(windowRecord))
            states.set(windowRecord, { open: false, turn: 0, anchor: null, ready: null, unwatch: null });
        return states.get(windowRecord);
    };
    // true while the page is still loading
    const isOpen = (windowRecord) => !!windowRecord && !!states.get(windowRecord)?.open;

    // makes the view if needed, `ready` resolves once its page is listening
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
            // a new view gets the focus, give it back if you were typing
            // has to be setImmediate, it doesn't stick from inside the event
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
            return; // only a click closes it while it loads
        setTimeout(() => {
            try {
                if (state.turn !== turn || !isAlive(view) || view.webContents.isFocused())
                    return;
                if (state.ownPress >= at - PRESS_LAG_MS || spec.extraViews?.(windowRecord).length)
                    return; // its own button handles the click, or a menu of its own has the focus
                // the page took the focus w/o a click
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

    // `show(webContents)` sends the page its data, right before it's visible
    // false if it got closed while loading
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
            popupDismiss.arm(windowRecord);
            await state.ready;
            if (state.turn !== turn || windowRecord.window.isDestroyed())
                return false;
            if (!isAlive(view))
                throw new Error('its page did not load');
            view.setBounds(fresh ? view.getBounds() : bounds); // a fresh page may have asked for another size already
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

    // `to: 'page'` gives the keyboard to the page instead of whatever had it
    // `keepPage` returns the view still running, the caller has to destroy it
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
    // clicked elsewhere, or went to another tab or app
    const dismiss = (windowRecord) => { if (isOpen(windowRecord)) (spec.onDismiss || close)(windowRecord); };

    async function toggle(windowRecord, options) {
        if (!isOpen(windowRecord))
            return open(windowRecord, options);
        close(windowRecord);
        return false;
    }

    // `stay` keeps its corner where it is and only moves up if it has to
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

    // a tab made later would cover it
    function raise(windowRecord) {
        const all = windowRecord.window.contentView, view = windowRecord[field];
        if (!view || all.children.at(-1) === view)
            return;
        all.removeChildView(view);
        all.addChildView(view);
    }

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
        // not for `stays`, a click in the toolbar doesn't answer it
        anchor: stays ? undefined : (windowRecord) => stateOf(windowRecord).anchor,
        onOwnPress: (windowRecord) => { stateOf(windowRecord).ownPress = Date.now(); },
        tooSoon: (windowRecord) => { const state = stateOf(windowRecord); return state.unasked && Date.now() - (state.shownAt || Date.now()) < UNSEEN_MS; },
        keepOnBlur: stays,
        close: dismiss,
    });
    return { open, toggle, close, isOpen, resize, raise, send };
}

module.exports = { definePanel };
