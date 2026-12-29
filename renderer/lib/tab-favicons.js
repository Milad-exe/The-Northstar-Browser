// a tab's title and icon
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabFavicons = function createTabFavicons(ctx) {
        const { tabs, essentialsUi } = ctx;
        const INTERNAL_ICONS = { settings: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.75\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path class=\"i-tint\" fill=\"currentColor\" stroke=\"none\" fill-opacity=\".22\" fill-rule=\"evenodd\" d=\"M8.89 6.61Q9.45 6.28 9.49 5.63L9.57 4.12Q9.68 2.12 11.68 2.12L12.32 2.12Q14.32 2.12 14.43 4.12L14.51 5.63Q14.55 6.28 15.12 6.61L15.12 6.61Q15.68 6.93 16.26 6.64L17.61 5.96Q19.4 5.06 20.4 6.79L20.72 7.33Q21.72 9.06 20.05 10.15L18.78 10.98Q18.23 11.34 18.23 12L18.23 12Q18.23 12.66 18.78 13.02L20.05 13.85Q21.72 14.94 20.72 16.67L20.4 17.21Q19.4 18.94 17.61 18.04L16.26 17.36Q15.68 17.07 15.12 17.4L15.12 17.4Q14.55 17.72 14.51 18.37L14.43 19.88Q14.32 21.88 12.32 21.88L11.68 21.88Q9.68 21.88 9.57 19.88L9.49 18.37Q9.45 17.72 8.89 17.4L8.89 17.4Q8.32 17.07 7.74 17.36L6.39 18.04Q4.6 18.94 3.6 17.21L3.28 16.67Q2.28 14.94 3.95 13.85L5.22 13.02Q5.77 12.66 5.77 12L5.77 12Q5.77 11.34 5.22 10.98L3.95 10.15Q2.28 9.06 3.28 7.33L3.6 6.79Q4.6 5.06 6.39 5.96L7.74 6.64Q8.32 6.93 8.89 6.61ZM8.87 12A3.13 3.13 0 1 1 15.13 12A3.13 3.13 0 1 1 8.87 12Z\"/><path d=\"M8.89 6.61Q9.45 6.28 9.49 5.63L9.57 4.12Q9.68 2.12 11.68 2.12L12.32 2.12Q14.32 2.12 14.43 4.12L14.51 5.63Q14.55 6.28 15.12 6.61L15.12 6.61Q15.68 6.93 16.26 6.64L17.61 5.96Q19.4 5.06 20.4 6.79L20.72 7.33Q21.72 9.06 20.05 10.15L18.78 10.98Q18.23 11.34 18.23 12L18.23 12Q18.23 12.66 18.78 13.02L20.05 13.85Q21.72 14.94 20.72 16.67L20.4 17.21Q19.4 18.94 17.61 18.04L16.26 17.36Q15.68 17.07 15.12 17.4L15.12 17.4Q14.55 17.72 14.51 18.37L14.43 19.88Q14.32 21.88 12.32 21.88L11.68 21.88Q9.68 21.88 9.57 19.88L9.49 18.37Q9.45 17.72 8.89 17.4L8.89 17.4Q8.32 17.07 7.74 17.36L6.39 18.04Q4.6 18.94 3.6 17.21L3.28 16.67Q2.28 14.94 3.95 13.85L5.22 13.02Q5.77 12.66 5.77 12L5.77 12Q5.77 11.34 5.22 10.98L3.95 10.15Q2.28 9.06 3.28 7.33L3.6 6.79Q4.6 5.06 6.39 5.96L7.74 6.64Q8.32 6.93 8.89 6.61ZM8.87 12a3.13 3.13 0 1 0 6.26 0a3.13 3.13 0 1 0 -6.26 0z\"/></svg>", history: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.75\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path class=\"i-tint\" fill=\"currentColor\" stroke=\"none\" fill-opacity=\".22\" fill-rule=\"evenodd\" d=\"M2.61 12a9.67 9.67 0 1 0 19.34 0a9.67 9.67 0 1 0 -19.34 0\"/><path d=\"M2.6 12A9.67 9.67 0 1 0 5.29 5.23M2.07 2.86L2.07 7.24Q2.07 8.24 3.07 8.24L7.44 8.24M11.74 6.63L11.74 11Q11.74 12 12.6 12.51L15.18 14.04\"/></svg>", bookmarks: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.75\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path class=\"i-tint\" fill=\"currentColor\" stroke=\"none\" fill-opacity=\".22\" fill-rule=\"evenodd\" d=\"M6.06 5.36Q6.06 3.36 8.06 3.36L15.94 3.36Q17.94 3.36 17.94 5.36L17.94 19.18Q17.94 21.18 16.39 19.91L13.55 17.59Q12 16.32 10.45 17.59L7.61 19.91Q6.06 21.18 6.06 19.18Z\"/><path d=\"M6.06 5.36Q6.06 3.36 8.06 3.36L15.94 3.36Q17.94 3.36 17.94 5.36L17.94 19.18Q17.94 21.18 16.39 19.91L13.55 17.59Q12 16.32 10.45 17.59L7.61 19.91Q6.06 21.18 6.06 19.18Z\"/></svg>" };
        const markHomeTab = (index, url) => {
            const btn = tabs.get(index);
            if (!btn)
                return;
            btn.dataset.home = (url === 'home' || url === 'newtab') ? '1' : '';
            // our own pages have no favicon
            const page = String(url || '').split('/')[0];
            if (INTERNAL_ICONS[page]) {
                const el = document.createElement('div');
                el.className = 'tab-favicon internal';
                el.innerHTML = INTERNAL_ICONS[page];
                const cur = btn.querySelector('.tab-favicon');
                if (cur) cur.replaceWith(el);
                else btn.insertBefore(el, btn.firstChild);
                btn.classList.add('has-favicon');
            }
            else {
                const cur = btn.querySelector('.tab-favicon.internal');
                if (cur) { cur.remove(); btn.classList.remove('has-favicon'); }
            }
        };
        function updateTabTitle(index, title, faviconUrl) {
            const btn = tabs.get(index);
            if (!btn)
                return;
            const span = btn.querySelector('.tab-title');
            if (span) {
                span.textContent = title || `Tab ${index + 1}`;
                btn.title = span.textContent;
            }
            // an icon the user picked always wins
            if (btn.dataset.customIcon) {
                if (!btn.querySelector('.tab-favicon.custom-icon'))
                    applyCustomTabIcon(index, btn.dataset.customIcon);
                return;
            }
            let faviconEl = btn.querySelector('.tab-favicon');
            if (faviconUrl) {
                if (!faviconEl || faviconEl.tagName !== 'IMG') {
                    const img = document.createElement('img');
                    img.className = 'tab-favicon';
                    if (faviconEl)
                        faviconEl.replaceWith(img);
                    else
                        btn.insertBefore(img, span);
                    faviconEl = img;
                }
                // one page can send a lot of url-updated events
                if (faviconEl.dataset.srcKey !== faviconUrl) {
                    faviconEl.dataset.srcKey = faviconUrl;
                    delete faviconEl.dataset.faviconRetried;
                    faviconEl.alt = '';
                    // an image can hang w/o ever firing onerror, so give up after a
                    // while and let main fetch it
                    const guard = setTimeout(() => {
                        if (faviconEl.tagName === 'IMG' && !faviconEl.dataset.faviconRetried && !faviconEl.complete) {
                            onFaviconError(index, faviconEl, faviconUrl);
                        }
                    }, 3000);
                    faviconEl.onload = () => { clearTimeout(guard); markFaviconResolved(index); };
                    faviconEl.onerror = () => { clearTimeout(guard); onFaviconError(index, faviconEl, faviconUrl); };
                    faviconEl.src = faviconUrl;
                }
            }
            // our own pages keep their icon
            else if (faviconEl && !faviconEl.classList.contains('internal')) {
                faviconEl.remove();
                btn.classList.remove('has-favicon');
            }
        }
        // shows the icon while the page is still loading, slow sites can take 20 s+ to finish
        function markFaviconResolved(index) {
            tabs.get(index)?.classList.add('has-favicon');
            essentialsUi.refreshIcon(index);
        }
        // on Windows the file:// chrome sometimes can't load a remote favicon, so have main fetch it
        async function onFaviconError(index, el, url) {
            if (!el || !url || el.dataset.faviconRetried)
                return setFaviconFallback(index, el);
            el.dataset.faviconRetried = '1';
            let dataUrl = '';
            try {
                dataUrl = await window.tab.fetchFavicon?.(url);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'onFaviconError: ' + e); }
            if (dataUrl && el.isConnected) {
                el.onload = () => markFaviconResolved(index);
                el.onerror = () => setFaviconFallback(index, el); // shouldn't happen with a data: url
                el.src = dataUrl;
            }
            else {
                setFaviconFallback(index, el);
            }
        }
        function applyCustomTabIcon(index, icon) {
            const btn = tabs.get(index);
            if (!btn) return;
            const cur = btn.querySelector('.tab-favicon');
            if (!icon) {
                // otherwise the tab keeps the old emoji
                btn.dataset.customIcon = '';
                setFaviconFallback(index, cur);
                return;
            }
            btn.dataset.customIcon = icon;
            const div = document.createElement('div');
            div.className = 'tab-favicon default custom-icon';
            div.textContent = icon;
            if (cur) cur.replaceWith(div);
            else btn.insertBefore(div, btn.querySelector('.tab-title'));
            btn.classList.add('has-favicon');
        }
        function setFaviconFallback(index, el) {
            const div = document.createElement('div');
            div.className = 'tab-favicon default globe';
            div.setAttribute('aria-hidden', 'true');
            const custom = tabs.get(index)?.dataset.customIcon;
            if (custom) return applyCustomTabIcon(index, custom);
            if (el && el.isConnected)
                el.replaceWith(div);
            else {
                const b = tabs.get(index);
                b?.querySelector('.tab-favicon')?.replaceWith(div);
            }
            tabs.get(index)?.classList.add('has-favicon');
        }
        return { updateTitle: updateTabTitle, applyCustomIcon: applyCustomTabIcon, markHomeTab };
    };
})(window);
