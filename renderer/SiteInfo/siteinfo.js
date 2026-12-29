"use strict";
// IIFE: compiled as a classic <script>; the wrapper keeps this page's
// top-level names out of the shared global scope.
(() => {
    const translate = (key, fallback) => {
        try { const v = window.Northstar?.i18n?.t(key); return (v && v !== key) ? v : fallback; }
        catch (e) { return fallback; }
    };
    try {
        window.Northstar.i18n.init(window.northstarI18n?.getSync() || {});
        window.Northstar.i18n.apply(document);
    }
    catch (e) { window.northstarLog?.debug('siteinfo', 'i18n: ' + e); }
    const api = window.siteInfoApi;
    const LOCK = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M4.22 11.84Q4.22 9.84 6.22 9.84L17.78 9.84Q19.78 9.84 19.78 11.84L19.78 19.72Q19.78 21.72 17.78 21.72L6.22 21.72Q4.22 21.72 4.22 19.72Z"/><path d="M4.22 11.84Q4.22 9.84 6.22 9.84L17.78 9.84Q19.78 9.84 19.78 11.84L19.78 19.72Q19.78 21.72 17.78 21.72L6.22 21.72Q4.22 21.72 4.22 19.72ZM7.68 9.84L7.68 6.6A4.32 4.32 0 0 1 16.32 6.6L16.32 9.84M12 14.38L12 16.97"/></svg>';
    const WARN = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M11.06 4.03Q12 2.26 12.94 4.03L21 19.2Q21.94 20.97 19.94 20.97L4.06 20.97Q2.06 20.97 3 19.2Z"/><path d="M11.06 4.03Q12 2.26 12.94 4.03L21 19.2Q21.94 20.97 19.94 20.97L4.06 20.97Q2.06 20.97 3 19.2ZM12 10.15L12 13.59M12 17.28L12.01 17.28"/></svg>';
    const escapeHtml = (s) => String(s || '').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
    function permRow(p) {
        const row = document.createElement('div');
        row.className = 'perm';
        const label = document.createElement('span');
        label.className = 'perm-label';
        label.textContent = p.label;
        // Three explicit states. The default is "Ask" (block-by-default: the site
        // must prompt before using the resource) — it must NOT read as "Allow".
        const stateButtons = document.createElement('div');
        stateButtons.className = 'seg';
        const ask = document.createElement('button');
        ask.textContent = translate('site.ask', 'Ask');
        const allow = document.createElement('button');
        allow.textContent = translate('site.allow', 'Allow');
        const block = document.createElement('button');
        block.textContent = translate('site.block', 'Block');
        const paint = (state) => {
            const s = (state === 'allow' || state === 'block') ? state : 'ask';
            ask.classList.toggle('on', s === 'ask');
            allow.classList.toggle('on', s === 'allow');
            block.classList.toggle('on', s === 'block');
        };
        paint(p.state);
        // 'ask' clears any stored decision (Features/site-permissions.js#set).
        ask.addEventListener('click', () => { paint('ask'); api.setPermission(p.name, 'ask'); });
        allow.addEventListener('click', () => { paint('allow'); api.setPermission(p.name, 'allow'); });
        block.addEventListener('click', () => { paint('block'); api.setPermission(p.name, 'block'); });
        stateButtons.appendChild(ask);
        stateButtons.appendChild(allow);
        stateButtons.appendChild(block);
        row.appendChild(label);
        row.appendChild(stateButtons);
        return row;
    }
    async function render() {
        let info = {};
        try {
            info = await api.getInfo();
        }
        catch (e) { window.northstarLog?.debug('siteinfo', 'render: ' + e); }
        const conn = document.getElementById('conn');
        conn.className = 'conn ' + (info.secure ? 'secure' : 'insecure');
        conn.innerHTML =
            `<span class="conn-icon">${info.secure ? LOCK : WARN}</span>` +
                `<div><div class="conn-title">${info.secure ? translate('site.secure', 'Connection is secure') : translate('site.insecure', 'Connection is not secure')}</div>` +
                `<div class="host">${escapeHtml(info.host)}</div></div>`;
        // Protections shield — checked = protections ON for this site.
        const shieldToggle = document.getElementById('shield-toggle');
        const shieldDesc = document.getElementById('shield-desc');
        shieldToggle.checked = !info.protectionOff;
        shieldDesc.textContent = info.protectionOff
            ? translate('site.protectionsOff', 'Protections are off for this site')
            : translate('site.protectionsOn', 'Blocking ads and trackers on this site');
        shieldToggle.addEventListener('change', () => {
            // Persist + close + reload happen main-side.
            api.setProtection(!shieldToggle.checked);
        });
        const perms = document.getElementById('perms');
        perms.innerHTML = '';
        const list = info.permissions || [];
        if (list.length)
            list.forEach(p => perms.appendChild(permRow(p)));
        else
            perms.innerHTML = `<div class="perm-empty">${escapeHtml(translate('site.noPermissions', 'No permissions requested'))}</div>`;
        // Site style: your own CSS for this host, applied live as you type
        // (saved main-side). A private window shows it but can't change it.
        const styleSection = document.getElementById('style-section');
        const styleField = document.getElementById('style');
        const styleNote = document.getElementById('style-note');
        if (info.styleHost) {
            styleSection.hidden = false;
            styleField.value = info.siteStyle || '';
            if (info.private) {
                styleField.readOnly = true;
                styleNote.textContent = translate('site.styleReadOnly', 'Site styles can’t be changed in a private window.');
            }
            else {
                styleNote.textContent = translate('site.styleNote', 'Applies to every page on {host}.').replace('{host}', info.styleHost);
                let t = null;
                styleField.addEventListener('input', () => {
                    clearTimeout(t);
                    t = setTimeout(() => { api.setStyle(styleField.value).catch(() => { }); }, 250);
                });
                // Tab types two spaces, as in any code field.
                styleField.addEventListener('keydown', (e) => {
                    if (e.key !== 'Tab' || e.shiftKey) return;
                    e.preventDefault();
                    styleField.setRangeText('  ', styleField.selectionStart, styleField.selectionEnd, 'end');
                    styleField.dispatchEvent(new Event('input'));
                });
            }
        }
        const clearBtn = document.getElementById('clear');
        if (typeof info.cookieCount === 'number' && info.cookieCount > 0) {
            clearBtn.textContent = `${translate('site.clear', 'Clear cookies and site data')} (${info.cookieCount})`;
        }
        clearBtn.addEventListener('click', async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = translate('site.clearing', 'Clearing…');
            try {
                await api.clearData();
            }
            catch (e) { window.northstarLog?.debug('siteinfo', 'render: ' + e); }
            btn.textContent = translate('site.cleared', 'Cleared');
            setTimeout(() => api.close(), 700);
        });
        // Size the overlay view to the card's actual height.
        requestAnimationFrame(() => {
            const h = document.getElementById('card').getBoundingClientRect().height;
            api.resize(h + 14);
        });
    }
    document.addEventListener('DOMContentLoaded', render);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape')
        api.close(); });
})();
