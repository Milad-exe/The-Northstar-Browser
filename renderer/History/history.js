"use strict";
// History — a visit list grouped by day, filterable, with per-row removal.
//
// Was a flat stack of rows with the full URL under every title and a permanent
// × on the right; the page had no search at all, which for a list capped at
// 50k entries is the one control it cannot do without.
(() => {
    document.addEventListener('DOMContentLoaded', async () => {
        const listEl = document.getElementById('list');
        const searchEl = document.getElementById('search');
        const countEl = document.getElementById('count');
        const i18n = window.Northstar?.i18n;
        try { i18n?.init((window.northstarSettings?.getSync() || {}).i18n || {}); i18n?.apply(document); }
        catch (e) { window.northstarLog?.debug('history', 'i18n: ' + e); }
        // t() falls through to the key when a string is missing, so a plain
        // `|| fallback` never fires. This one checks for that.
        const T = (key, fallback) => {
            const v = i18n?.t(key);
            return (!v || v === key) ? fallback : v;
        };

        // A click anywhere on the page dismisses the chrome's menu (it is an
        // overlay above this view, so it cannot see the click itself).
        document.addEventListener('click', async () => {
            try { await window.menu?.close(); }
            catch (e) { window.northstarLog?.debug('history', 'menu close: ' + e); }
        });

        let entries = [];
        try { entries = await window.browserHistory.get() || []; }
        catch (e) { window.northstarLog?.debug('history', 'load: ' + e); }

        const dayKey = (iso) => {
            const d = new Date(iso);
            return Number.isNaN(d.getTime()) ? '' : d.toDateString();
        };
        const dayLabel = (iso) => {
            const d = new Date(iso);
            const today = new Date();
            const yesterday = new Date(Date.now() - 86400000);
            if (d.toDateString() === today.toDateString()) return T('history.today', 'Today');
            if (d.toDateString() === yesterday.toDateString()) return T('history.yesterday', 'Yesterday');
            return i18n ? i18n.date(d) : d.toLocaleDateString();
        };

        function hostOf(url) {
            try { return new URL(url).hostname.replace(/^www\./, ''); }
            catch { return url; }
        }

        function makeRow(entry) {
            const row = document.createElement('div');
            row.className = 'list-row';
            row.tabIndex = 0;
            row.setAttribute('role', 'link');

            // Favicon with a letter fallback — a list of titles alone is much
            // harder to scan than one with marks down its left edge.
            const host = hostOf(entry.url);
            const fallback = document.createElement('span');
            fallback.className = 'icon-fallback';
            fallback.textContent = (host || '·').charAt(0).toUpperCase();
            row.appendChild(fallback);
            (async () => {
                try {
                    const data = await window.faviconCache?.get(host);
                    if (!data) return;
                    const img = document.createElement('img');
                    img.className = 'icon';
                    img.src = data;
                    img.alt = '';
                    fallback.replaceWith(img);
                }
                catch (e) { window.northstarLog?.debug('history', 'favicon: ' + e); }
            })();

            const text = document.createElement('div');
            text.className = 'text';
            // Meaning, not data (ui-polish U2-5): the title, then host + first
            // path segment — no https://, www. or query. The full URL is the
            // row's tooltip. A missing title shows the host, the path below it.
            const shown = window.Northstar?.rowText
                ? window.Northstar.rowText(entry.title, entry.url)
                : { primary: entry.title || host || 'Untitled', secondary: entry.url };
            const title = document.createElement('div');
            title.className = 'title';
            title.textContent = shown.primary || 'Untitled';
            const sub = document.createElement('div');
            sub.className = 'sub';
            sub.textContent = shown.secondary;
            row.title = entry.url || '';
            text.append(title, sub);
            row.appendChild(text);

            if (entry.profile) {
                const badge = document.createElement('span');
                badge.className = 'profile-badge';
                badge.textContent = entry.profileName || 'container';
                row.appendChild(badge);
            }

            const time = document.createElement('span');
            time.className = 'meta';
            const at = new Date(entry.timestamp);
            time.textContent = i18n ? i18n.time(at) : at.toLocaleTimeString();
            row.appendChild(time);

            // Open in a new tab (background), next to Remove.
            const openNew = () => {
                if (!entry.url) return;
                try { window.browserBookmarks?.openInNewTab?.(entry.url, false); }
                catch (err) { window.northstarLog?.debug('history', 'open in new tab: ' + err); }
            };
            const newTab = document.createElement('button');
            newTab.className = 'row-action row-action-open';
            newTab.title = T('history.openNewTab', 'Open in new tab');
            newTab.setAttribute('aria-label', newTab.title);
            newTab.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M5.52 5.52L16.32 5.52A2.16 2.16 0 0 1 18.48 7.68L18.48 18.48A2.16 2.16 0 0 1 16.32 20.64L5.52 20.64A2.16 2.16 0 0 1 3.36 18.48L3.36 7.68A2.16 2.16 0 0 1 5.52 5.52Z"/><path d="M14.16 3.36L19.64 3.36Q20.64 3.36 20.64 4.36L20.64 9.84M20.39 3.61L9.84 14.16M18.48 13.08L18.48 18.48A2.16 2.16 0 0 1 16.32 20.64L5.52 20.64A2.16 2.16 0 0 1 3.36 18.48L3.36 7.68A2.16 2.16 0 0 1 5.52 5.52L10.92 5.52"/></svg>';
            newTab.addEventListener('click', (e) => { e.stopPropagation(); openNew(); });
            row.appendChild(newTab);

            const remove = document.createElement('button');
            remove.className = 'row-action';
            remove.setAttribute('aria-label', T('history.remove', 'Remove from history'));
            remove.title = T('history.remove', 'Remove from history');
            remove.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
            remove.addEventListener('click', async (e) => {
                e.stopPropagation();
                try {
                    if (await window.browserHistory.remove(entry.url, entry.timestamp)) {
                        entries = entries.filter(x => !(x.url === entry.url && x.timestamp === entry.timestamp));
                        render(searchEl.value);
                    }
                }
                catch (err) { window.northstarLog?.debug('history', 'remove: ' + err); }
            });
            row.appendChild(remove);

            const open = () => {
                if (!entry.url) return;
                if (entry.profile && window.tab?.openInContainer)
                    window.tab.openInContainer(entry.profile, entry.url);
                else
                    window.electronAPI.navigateActiveTab(entry.url);
            };
            // Ctrl/Cmd-click or middle-click → a background tab, like a link.
            row.addEventListener('click', (e) => { if (e.ctrlKey || e.metaKey) openNew(); else open(); });
            row.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openNew(); } });
            row.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
            });
            return row;
        }

        const BATCH = 250;       // rows built per step while scrolling
        let moreObserver = null; // watches the end of the list for the next batch
        function render(query = '') {
            const q = query.trim().toLowerCase();
            const shown = q
                ? entries.filter(e => (e.title || '').toLowerCase().includes(q) || (e.url || '').toLowerCase().includes(q))
                : entries;
            listEl.textContent = '';
            countEl.textContent = shown.length
                ? (shown.length === 1
                    ? T('history.visit', '1 visit')
                    : T('history.visits', '{n} visits').replace('{n}', i18n ? i18n.number(shown.length) : shown.length))
                : '';

            if (!shown.length) {
                const empty = document.createElement('div');
                empty.className = 'page-empty';
                const strong = document.createElement('strong');
                strong.textContent = q
                    ? (T('history.noMatches', 'No matching pages'))
                    : (T('history.empty', 'Nothing here yet'));
                empty.append(strong, q
                    ? (T('history.noMatchesHint', 'Try a different word.'))
                    : (T('history.emptyHint', 'Pages you visit will show up here.')));
                listEl.appendChild(empty);
                return;
            }

            // One card per day, so the eye has something to anchor on when
            // scrolling months of visits. Rows are built a batch at a time as
            // you near the end: history can hold 50,000 visits, and building
            // them all at once (again on every search keystroke) took seconds.
            let currentDay = null, card = null, done = 0;
            const sentinel = document.createElement('div');
            sentinel.className = 'list-more';
            sentinel.setAttribute('aria-hidden', 'true');
            const more = () => {
                const end = Math.min(shown.length, done + BATCH);
                for (; done < end; done++) {
                    const entry = shown[done];
                    const key = dayKey(entry.timestamp);
                    if (key !== currentDay) {
                        currentDay = key;
                        const wrap = document.createElement('section');
                        wrap.className = 'day';
                        const label = document.createElement('div');
                        label.className = 'group-label';
                        label.textContent = dayLabel(entry.timestamp);
                        card = document.createElement('div');
                        card.className = 'card';
                        wrap.append(label, card);
                        listEl.insertBefore(wrap, sentinel);
                    }
                    card.appendChild(makeRow(entry));
                }
                if (done >= shown.length) {
                    moreObserver?.disconnect();
                    sentinel.remove();
                }
            };
            listEl.appendChild(sentinel);
            moreObserver?.disconnect();
            moreObserver = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) more(); }, { rootMargin: '1200px 0px' });
            more();
            if (sentinel.isConnected)
                moreObserver.observe(sentinel);
        }

        // Filtering 50,000 visits is quick; rebuilding the list per keystroke
        // is not — wait for a pause in typing.
        let searchTimer = null;
        searchEl.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => render(searchEl.value), entries.length > 2000 ? 120 : 0);
        });
        document.getElementById('clear-all').addEventListener('click', async () => {
            try {
                await window.browserHistory.clear?.();
                entries = [];
                render(searchEl.value);
            }
            catch (e) { window.northstarLog?.debug('history', 'clear: ' + e); }
        });
        render();
    });
})();
