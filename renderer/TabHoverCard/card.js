'use strict';
(() => {
    const translate = (key, fallback) => {
        try { const v = window.Northstar?.i18n?.t(key); return (v && v !== key) ? v : fallback; }
        catch (e) { return fallback; }
    };
    try {
        window.Northstar.i18n.init(window.northstarI18n?.getSync() || {});
    }
    catch (e) { /* the English text is used instead */ }

    const card = document.getElementById('card');
    const title = document.getElementById('title');
    const site = document.getElementById('site');
    const state = document.getElementById('state');
    const preview = document.getElementById('preview');

    const STATE = {
        slept: () => [translate('hovercard.slept', 'Sleeping to save memory. It reloads when you open it.'), false],
        crashed: () => [translate('hovercard.crashed', 'This tab stopped working. Reload to try again.'), true],
        audio: () => [translate('hovercard.audio', 'Playing audio'), false],
        muted: () => [translate('hovercard.muted', 'Muted'), false],
        mic: () => [translate('hovercard.mic', 'Using your microphone'), true],
        camera: () => [translate('hovercard.camera', 'Using your camera'), true],
        private: () => [translate('hovercard.private', 'Private tab'), false],
    };

    window.hoverCard?.onData((d) => {
        title.textContent = d.title || d.site || translate('hovercard.untitled', 'Untitled');
        site.textContent = d.site || '';
        card.classList.toggle('is-label', !!d.label);
        const s = d.state && STATE[d.state] ? STATE[d.state]() : null;
        state.hidden = !s;
        state.textContent = s ? s[0] : '';
        state.classList.toggle('warn', !!(s && s[1]));
        // not in a requestAnimationFrame, those can be paused while the view is hidden and it stays
        // hidden until it gets a size
        // decode the preview first so its height counts
        const report = () => {
            const r = card.getBoundingClientRect();
            window.hoverCard.reportSize({ seq: d.seq, width: r.width, height: r.height });
        };
        card.classList.toggle('has-preview', !!d.preview);
        if (d.preview) {
            preview.hidden = false;
            preview.src = d.preview;
            preview.decode().catch(() => { preview.hidden = true; card.classList.remove('has-preview'); }).then(report);
        }
        else {
            preview.hidden = true;
            preview.removeAttribute('src');
            report();
        }
    });

    const surfaceAnim = window.Northstar && window.Northstar.surfaceAnim;
    if (card && surfaceAnim && window.overlayAnim) {
        window.overlayAnim.onEnter(() => surfaceAnim.enterCard(card));
        window.overlayAnim.onLeave(() => surfaceAnim.exitCard(card, () => window.overlayAnim.leaveDone()));
    }
})();
