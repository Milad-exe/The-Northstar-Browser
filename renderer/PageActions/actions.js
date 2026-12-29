"use strict";
// keeps no state, the chrome sends it and handles whatever gets picked
(() => {
    const api = window.overlayPageActions;
    if (!api)
        return;

    const el = (id) => document.getElementById(id);
    // wait for it, otherwise closing can tear this down before the action has run
    const send = async (action) => {
        try { await api.run(action); }
        finally { api.close(); }
    };

    for (const [id, action] of [
        ['pa-share', 'copy-link'],
        ['pa-reader', 'reader'],
        ['pa-pip', 'pip'],
        ['pa-bookmark', 'bookmark'],
        ['pa-extensions', 'extensions'],
        ['pa-downloads', 'downloads'],
        ['pa-focus', 'focus'],
        ['pa-security', 'site-info'],
    ]) {
        el(id)?.addEventListener('click', () => send(action));
    }

    // `available` lists what applies to this page, the rest is dimmed so the layout doesn't change
    api.onState((s) => {
        const has = new Set(s?.available || []);
        for (const [id, key] of [['pa-reader', 'reader'], ['pa-pip', 'pip'], ['pa-downloads', 'downloads']]) {
            const b = el(id);
            if (b)
                b.disabled = !has.has(key);
        }
        el('pa-bookmark')?.classList.toggle('on', !!s?.bookmarked);
        el('pa-focus')?.classList.toggle('on', !!s?.focus);

        const sec = el('pa-security');
        const secure = !!s?.secure;
        sec?.classList.toggle('secure', secure);
        const text = el('pa-sec-text');
        if (text)
            text.textContent = s?.internal ? 'Northstar page' : (secure ? 'Connection is secure' : 'Not secure');
        const host = el('pa-sec-host');
        if (host)
            host.textContent = s?.host || '';
    });

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape')
            return;
        e.preventDefault();
        api.close();
    }, true);
})();
// main hides the view once the exit is done
(function () {
    try {
        var card = document.getElementById('panel');
        var surfaceAnim = window.Northstar && window.Northstar.surfaceAnim;
        if (card && surfaceAnim && window.overlayAnim) {
            window.overlayAnim.onEnter(function () { surfaceAnim.enterCard(card); });
            window.overlayAnim.onLeave(function () { surfaceAnim.exitCard(card, function () { window.overlayAnim.leaveDone(); }); });
        }
    }
    catch (e) { /* the animation is optional */ }
})();
