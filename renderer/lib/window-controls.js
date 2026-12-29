// minimize, maximize and close, or the room for them where the system draws its own
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createWindowControls = function createWindowControls() {
        function placeWindowControls() {
            const wc = document.getElementById('window-controls');
            if (!wc || !window.windowControls || window.windowControls.platform === 'darwin')
                return;
            const side = document.documentElement.dataset.tabbar !== 'top';
            const host = document.getElementById(side ? 'utility-bar' : 'tab-bar');
            if (host && wc.parentElement !== host)
                host.appendChild(wc);
        }
        function initWindowControls() {
            const container = document.getElementById('window-controls');
            if (!container || !window.windowControls)
                return;
            // macOS leaves room for the traffic lights, elsewhere our own buttons go top right
            document.documentElement.dataset.platform = window.windowControls.platform;
            if (window.windowControls.platform === 'darwin') {
                container.style.width = '72px'; // room for the traffic lights
                container.classList.add('wc-mac');
                return;
            }
            // Windows draws the caption buttons itself, so leave room for them
            if (window.windowControls.platform === 'win32') {
                container.classList.add('wc-native');
                placeWindowControls();
                return;
            }
            // only Linux gets our own buttons
            container.innerHTML = `
            <button class="wc-btn wc-minimize" id="wc-minimize" title="Minimize">
              <svg viewBox="0 0 10 1"><rect width="10" height="1" fill="currentColor"/></svg>
            </button>
            <button class="wc-btn wc-maximize" id="wc-maximize" title="Maximize">
              <svg viewBox="0 0 10 10" fill="none"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor"/></svg>
            </button>
            <button class="wc-btn wc-close" id="wc-close" title="Close">
              <svg viewBox="0 0 10 10"><line x1="0" y1="0" x2="10" y2="10" stroke="currentColor" stroke-width="1.2"/><line x1="10" y1="0" x2="0" y2="10" stroke="currentColor" stroke-width="1.2"/></svg>
            </button>`;
            container.classList.add('wc-win');
            document.getElementById('wc-close')?.addEventListener('click', () => window.windowControls.close());
            document.getElementById('wc-minimize')?.addEventListener('click', () => window.windowControls.minimize());
            document.getElementById('wc-maximize')?.addEventListener('click', () => window.windowControls.maximize());
            // lets the buttons reach the corner of the screen when maximized
            const markMaximized = (isMax) => { document.documentElement.dataset.maximized = isMax ? '1' : ''; };
            window.windowControls.isMaximized?.().then(markMaximized).catch((e) => window.northstarLog?.debug('renderer', 'isMaximized: ' + e));
            window.windowControls.onMaximizeChanged((isMax) => {
                markMaximized(isMax);
                const btn = document.getElementById('wc-maximize');
                if (!btn)
                    return;
                btn.title = isMax ? 'Restore' : 'Maximize';
                btn.innerHTML = isMax
                    ? `<svg viewBox="0 0 10 10" fill="none"><rect x="2" y="0" width="8" height="8" stroke="currentColor"/><rect x="0" y="2" width="8" height="8" stroke="currentColor" fill="var(--surface-container-lowest)"/></svg>`
                    : `<svg viewBox="0 0 10 10" fill="none"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor"/></svg>`;
            });
            placeWindowControls();
        }
        return { init: initWindowControls, place: placeWindowControls };
    };
})(window);
