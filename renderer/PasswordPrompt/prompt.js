"use strict";
(() => {
    (function () {
        'use strict';
        const siteEl = document.getElementById('site');
        const userEl = document.getElementById('user');
        window.pwPrompt.onData((d) => {
            if (!d)
                return;
            let host = d.origin;
            try {
                host = new URL(d.origin).host;
            }
            catch (e) { window.northstarLog?.debug('prompt', 'prompt: ' + e); }
            siteEl.textContent = host;
            userEl.textContent = d.username || '(no username)';
        });
        document.getElementById('save').addEventListener('click', () => window.pwPrompt.save());
        document.getElementById('never').addEventListener('click', () => window.pwPrompt.never());
        document.getElementById('close').addEventListener('click', () => window.pwPrompt.close());
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape')
            window.pwPrompt.close(); });
    })();
})();
