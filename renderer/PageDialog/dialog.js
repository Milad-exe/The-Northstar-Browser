'use strict';
// The page dialog card (features/page-dialogs.js): alert / confirm / prompt,
// "Leave site?" / "Reload site?", and a site's or proxy's sign-in request.
(() => {
    const translate = (key, fallback) => {
        try { const v = window.Northstar?.i18n?.t(key); return (v && v !== key) ? v : fallback; }
        catch (e) { return fallback; }
    };
    try { window.Northstar.i18n.init(window.northstarI18n?.getSync() || {}); }
    catch (e) { console.error(e); /* English fallbacks */ }

    const $ = (id) => document.getElementById(id);
    const card = $('panel'), title = $('title'), msg = $('msg'), input = $('input'), ok = $('ok'), cancel = $('cancel');
    const signin = $('signin'), user = $('user'), pass = $('pass'), realm = $('realm'), insecure = $('insecure');
    let kind = 'alert';
    let done = false;

    const answer = (yes) => {
        if (done) return;
        done = true;
        if (kind === 'signin') window.jsDialog.answer(yes, yes ? user.value : null, yes ? pass.value : null);
        else window.jsDialog.answer(yes, kind === 'prompt' && yes ? input.value : null);
    };

    // The view is sized to the card, so the page under it stays clickable.
    const report = () => {
        try { window.jsDialog.size(Math.ceil(card.getBoundingClientRect().height)); }
        catch (e) { console.error(e); }
    };
    try { new ResizeObserver(report).observe(card); }
    catch (e) { console.error(e); }

    // { kind: alert|confirm|prompt|leave|reload, host, message, value }
    // or { kind: signin, host, proxy, realm, secure, username, password }
    window.jsDialog?.onData((d) => {
        done = false;
        kind = d.kind || 'alert';
        const unload = kind === 'leave' || kind === 'reload';
        if (unload) {
            title.textContent = kind === 'reload' ? translate('dialog.reloadTitle', 'Reload site?') : translate('dialog.leaveTitle', 'Leave site?');
            msg.textContent = translate('dialog.unsaved', 'Changes you made may not be saved.');
            ok.textContent = kind === 'reload' ? translate('dialog.reload', 'Reload') : translate('dialog.leave', 'Leave');
        }
        else if (kind === 'signin') {
            title.textContent = translate('dialog.signinTitle', 'Sign in');
            msg.textContent = (d.proxy ? translate('dialog.signinProxy', 'The proxy {host} requires a username and password.')
                : translate('dialog.signinSite', '{host} requires a username and password.')).replace('{host}', d.host || '');
            // The realm is the server's own words: shown as text, quoted.
            realm.textContent = d.realm ? translate('dialog.signinRealm', 'It says: “{realm}”').replace('{realm}', d.realm) : '';
            ok.textContent = translate('dialog.signin', 'Sign in');
        }
        else {
            title.textContent = d.host ? translate('dialog.says', '{host} says').replace('{host}', d.host) : '';
            msg.textContent = d.message || '';
            ok.textContent = translate('dialog.ok', 'OK');
        }
        cancel.textContent = translate('dialog.cancel', 'Cancel');
        cancel.hidden = kind === 'alert';
        input.hidden = kind !== 'prompt';
        input.value = d.value || '';
        signin.hidden = kind !== 'signin';
        if (kind !== 'signin') realm.textContent = '';
        insecure.textContent = kind === 'signin' && !d.proxy && !d.secure ? translate('dialog.signinInsecure', 'Your connection to this site is not private.') : '';
        $('user-label').textContent = translate('dialog.username', 'Username');
        $('pass-label').textContent = translate('dialog.password', 'Password');
        user.value = kind === 'signin' ? (d.username || '') : '';
        pass.value = kind === 'signin' ? (d.password || '') : '';
        report();
        setTimeout(() => {
            try {
                if (kind === 'prompt') { input.focus(); input.select(); }
                else if (kind === 'signin') { (user.value ? pass : user).focus(); }
                else ok.focus();
            } catch (e) { console.error(e); }
        }, 0);
    });

    ok.addEventListener('click', () => answer(true));
    cancel.addEventListener('click', () => answer(false));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); answer(kind === 'alert'); }
        else if (e.key === 'Enter' && document.activeElement !== cancel) { e.preventDefault(); answer(true); }
    });

    const surfaceAnim = window.Northstar && window.Northstar.surfaceAnim;
    if (card && surfaceAnim && window.overlayAnim) {
        window.overlayAnim.onEnter(() => surfaceAnim.enterCard(card));
        window.overlayAnim.onLeave(() => surfaceAnim.exitCard(card, () => window.overlayAnim.leaveDone()));
    }
})();
