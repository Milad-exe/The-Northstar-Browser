// setVisible() is instant, so the fade has to happen inside the panel's own page
// don't scale the card, the view is sized to fit its shadow exactly
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.surfaceAnim = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    function reducedMotion() {
        try {
            return typeof matchMedia === 'function' &&
                matchMedia('(prefers-reduced-motion: reduce)').matches;
        }
        catch { return false; }
    }

    const EXIT_FALLBACK_MS = 400; // ms, in case transitionend never fires

    function enterCard(el) {
        if (!el || reducedMotion())
            return;
        el.classList.remove('surface-out');
        el.classList.add('surface-enter');
        const play = () => {
            el.classList.add('surface-in');
            el.classList.remove('surface-enter');
            let done = false;
            const end = () => {
                if (done) return;
                done = true;
                el.classList.remove('surface-in');
                el.removeEventListener && el.removeEventListener('transitionend', end);
            };
            el.addEventListener && el.addEventListener('transitionend', end);
            setTimeout(end, EXIT_FALLBACK_MS);
        };
        // two frames so the start state gets painted first
        if (typeof requestAnimationFrame === 'function')
            requestAnimationFrame(() => requestAnimationFrame(play));
        else
            play();
    }

    // closes right away, there's no exit animation
    function exitCard(el, done) {
        const finish = typeof done === 'function' ? done : function () {};
        if (el)
            el.classList.remove('surface-enter', 'surface-in', 'surface-out');
        finish();
    }

    return { enterCard, exitCard, reducedMotion };
});
