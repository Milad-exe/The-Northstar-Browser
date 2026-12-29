"use strict";
(() => {
    (function () {
        const listEl = document.getElementById('list');
        const ICONS = window.Northstar.rowIcons;
        const SVG_SEARCH = ICONS.search;
        const SVG_GLOBE = ICONS.globe;
        const SVG_BKMK = ICONS.bkmk;
        const SVG_HIST = ICONS.hist;
        const SVG_TAB = ICONS.tab;
        const isSearchType = (t) => t === 'action' || t === 'duckduckgo' || t === 'past-search';
        // search rows bold what the suggestion adds, page rows bold what you typed
        function highlight(text, query, cls, mode) {
            const frag = document.createDocumentFragment();
            for (const seg of window.Northstar.emphasis(text, query, mode || 'match')) {
                const s = document.createElement('span');
                s.className = (seg.strong ? 'strong' : 'thin') + (cls ? ' ' + cls : '');
                s.textContent = seg.text;
                frag.appendChild(s);
            }
            return frag;
        }
        // used to look up the icon
        function hostOf(item) {
            try {
                if (item.url)
                    return new URL(item.url).host;
            }
            catch (e) { window.northstarLog?.debug('suggestions', 'hostOf: ' + e); }
            if (item.type === 'navigate' && item.query) {
                const h = String(item.query).replace(/^https?:\/\//, '').split(/[/?#]/)[0];
                if (/\.[a-z]{2,}$/i.test(h))
                    return h;
            }
            return '';
        }
        function render(payload) {
            const { items = [], activeIndex = -1, query = '', engine = '' } = payload || {};
            listEl.innerHTML = '';
            items.forEach((item, idx) => {
                const el = document.createElement('div');
                el.className = 'item' + (idx === activeIndex ? ' active' : '');
                el.setAttribute('role', 'option');
                el.setAttribute('aria-selected', String(idx === activeIndex));
                const search = isSearchType(item.type);
                const icon = document.createElement('img');
                icon.className = 'fav';
                icon.alt = '';
                let fallback = SVG_GLOBE;
                // a clock for anything from your own history
                if (item.type === 'history' || item.type === 'past-search')
                    fallback = SVG_HIST;
                else if (search)
                    fallback = SVG_SEARCH;
                else if (item.type === 'bookmark')
                    fallback = SVG_BKMK;
                else if (item.type === 'switch-tab')
                    fallback = SVG_TAB;
                // cache only, otherwise typing would ping every suggested domain
                icon.src = fallback;
                if (!search) {
                    if (item.favicon && /^data:/.test(item.favicon)) {
                        icon.src = item.favicon;
                    }
                    else {
                        const host = hostOf(item);
                        if (host && window.overlaySuggestions.cachedFavicon) {
                            window.overlaySuggestions.cachedFavicon(host)
                                .then(d => { if (d) icon.src = d; })
                                .catch(() => { });
                        }
                    }
                }
                el.appendChild(icon);
                const main = document.createElement('span');
                main.className = 'main-label';
                const primary = document.createElement('span');
                primary.className = 'primary';
                const addSecondary = (text, opts) => {
                    const sep = document.createElement('span');
                    sep.className = 'sep';
                    sep.textContent = ' — ';
                    main.appendChild(sep);
                    const sec = document.createElement('span');
                    sec.className = 'secondary';
                    if (opts && opts.url)
                        sec.appendChild(highlight(text, query, 'url'));
                    else
                        sec.textContent = text;
                    main.appendChild(sec);
                };
                if (search) {
                    // a leading "?" only means "search", so don't show it
                    const forced = item.type === 'action' && /^\?\s*/.test(item.query || '');
                    const shownQuery = forced ? item.query.replace(/^\?\s*/, '') : (item.query || '');
                    primary.appendChild(highlight(shownQuery, forced ? shownQuery : query, '', 'completion'));
                    main.appendChild(primary);
                    if (item.type === 'action')
                        addSecondary(engine ? 'Search with ' + engine : 'Search');
                }
                else if (item.type === 'navigate') {
                    primary.appendChild(highlight(item.query || '', query));
                    main.appendChild(primary);
                    addSecondary('Visit');
                }
                else {
                    const title = item.title && item.title !== item.url ? item.title : item.url;
                    primary.appendChild(highlight(title || '', query));
                    main.appendChild(primary);
                    if (item.type === 'switch-tab')
                        addSecondary('Switch to tab');
                    else if (item.url)
                        addSecondary(window.Northstar.displayUrl(item.url), { url: true });
                    el.title = item.url || '';
                }
                el.appendChild(main);
                // hovering moves the selection, so there's only ever one highlighted row
                el.addEventListener('mouseenter', () => {
                    for (const c of listEl.children)
                        c.classList.toggle('active', c === el);
                    try { window.overlaySuggestions.hover && window.overlaySuggestions.hover(idx); }
                    catch (e) { window.northstarLog?.debug('suggestions', 'hover: ' + e); }
                });
                el.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    try {
                        window.overlaySuggestions.pointerDown && window.overlaySuggestions.pointerDown();
                    }
                    catch (e) { window.northstarLog?.debug('suggestions', 'addSecondary: ' + e); }
                    window.overlaySuggestions.select(item);
                });
                listEl.appendChild(el);
            });
        }
        window.overlaySuggestions.onData(render);
    })();
})();
