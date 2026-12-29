'use strict';
// "Wait" only closes this, "Stop page" has main kill the page's process
(() => {
    const translate = (key, fallback) => {
        try { const v = window.Northstar?.i18n?.t(key); return (v && v !== key) ? v : fallback; }
        catch (e) { return fallback; }
    };
    try {
        window.Northstar.i18n.init(window.northstarI18n?.getSync() || {});
        window.Northstar.i18n.apply(document);
    }
    catch (e) { /* the html has the English text */ }

    const card = document.getElementById('panel');
    const msg = document.getElementById('hang-msg');
    const wait = document.getElementById('wait');
    const stop = document.getElementById('stop');

    window.hangPrompt?.onData(({ host }) => {
        msg.textContent = translate('hang.title', '{host} isn’t responding').replace('{host}', host || 'This page');
    });
    wait.addEventListener('click', () => window.hangPrompt.wait());
    stop.addEventListener('click', () => window.hangPrompt.stop());
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.hangPrompt.wait(); });

    const surfaceAnim = window.Northstar && window.Northstar.surfaceAnim;
    if (card && surfaceAnim && window.overlayAnim) {
        window.overlayAnim.onEnter(() => { surfaceAnim.enterCard(card); try { wait.focus(); } catch (e) { } });
        window.overlayAnim.onLeave(() => surfaceAnim.exitCard(card, () => window.overlayAnim.leaveDone()));
    }
    try { wait.focus(); } catch (e) { }
})();
