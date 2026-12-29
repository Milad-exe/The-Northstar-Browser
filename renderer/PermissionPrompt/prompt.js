"use strict";
(() => {
    (function () {
        const ICONS = window.Northstar.permissionIcons;
        const iconEl = document.getElementById('icon');
        const questionEl = document.getElementById('q');
        const hostEl = document.getElementById('host');
        const rememberRow = document.getElementById('remember-row');
        const rememberEl = document.getElementById('remember');
        const allowBtn = document.getElementById('allow');
        const blockBtn = document.getElementById('block');
        let current = null;
        // ms. it pops up by itself, so ignore a click or Enter that was meant for the page
        const UNSEEN_MS = 500;
        let shownAt = 0;
        const allowIfSeen = () => { if (Date.now() - shownAt > UNSEEN_MS) answerRequest(true); };
        function hostOf(origin) {
            try {
                return new URL(origin).host;
            }
            catch {
                return origin || 'This site';
            }
        }
        function reportHeight() {
            requestAnimationFrame(() => {
                // only the card, main adds the room for the shadow
                const h = document.getElementById('card').getBoundingClientRect().height;
                try {
                    window.permissionUI.resize(h);
                }
                catch (e) { window.northstarLog?.debug('prompt', 'reportHeight: ' + e); }
            });
        }
        function render(data) {
            current = data;
            shownAt = Date.now();
            iconEl.innerHTML = ICONS[data.iconType] || ICONS.generic;
            // the caller can set its own question and buttons
            questionEl.textContent = data.title || `Allow this site to ${data.action}?`;
            allowBtn.textContent = data.allowLabel || 'Allow';
            blockBtn.textContent = data.blockLabel || 'Block';
            hostEl.textContent = hostOf(data.origin);
            // hidden where nothing gets remembered: private tabs and ask-every-time permissions
            if (data.checkbox === false)
                rememberRow.style.display = 'none';
            else {
                rememberRow.style.display = '';
                rememberEl.checked = true;
            }
            reportHeight();
        }
        // dismissed = Esc or a click outside, denies it this once but the site can ask again
        function answerRequest(allowed, dismissed = false) {
            if (!current)
                return;
            const remember = !dismissed && rememberRow.style.display !== 'none' && rememberEl.checked;
            const id = current.id;
            current = null;
            try {
                window.permissionUI.decide(id, allowed, remember, dismissed);
            }
            catch (e) { window.northstarLog?.debug('prompt', 'decide: ' + e); }
        }
        allowBtn.addEventListener('click', allowIfSeen);
        blockBtn.addEventListener('click', () => answerRequest(false));
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape')
                answerRequest(false, true);
            if (e.key === 'Enter' && !e.repeat && e.target.tagName !== 'BUTTON') // a focused button handles Enter itself
                allowIfSeen();
        });
        window.permissionUI.onData(render);
    })();
})();
