"use strict";
// Bookmarks — folders as sections, bookmarks as rows, filterable.
//
// The old page rendered folders and bookmarks as identical rows, so a folder
// read as a bookmark with a missing URL, and there was no way to search.
(() => {
    document.addEventListener('DOMContentLoaded', async () => {
        const listEl = document.getElementById('list');
        const searchEl = document.getElementById('search');
        const countEl = document.getElementById('count');
        const i18n = window.Northstar?.i18n;
        try { i18n?.init((window.northstarSettings?.getSync() || {}).i18n || {}); i18n?.apply(document); }
        catch (e) { window.northstarLog?.debug('bookmarks', 'i18n: ' + e); }
        // t() falls through to the key when a string is missing, so a plain
        // `|| fallback` never fires. This one checks for that.
        const T = (key, fallback) => {
            const v = i18n?.t(key);
            return (!v || v === key) ? fallback : v;
        };

        const FOLDER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/><path d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/></svg>';

        let tree = [];
        const load = async () => {
            try { tree = await window.browserBookmarks.getAll() || []; }
            catch (e) { window.northstarLog?.debug('bookmarks', 'load: ' + e); tree = []; }
        };

        const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };

        function makeRow(entry) {
            const row = document.createElement('div');
            row.className = 'list-row';
            row.tabIndex = 0;
            row.setAttribute('role', 'link');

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
                catch (e) { window.northstarLog?.debug('bookmarks', 'favicon: ' + e); }
            })();

            const text = document.createElement('div');
            text.className = 'text';
            const title = document.createElement('div');
            title.className = 'title';
            title.textContent = entry.title || host || entry.url;
            const sub = document.createElement('div');
            sub.className = 'sub';
            sub.textContent = entry.url;
            text.append(title, sub);
            row.appendChild(text);

            const remove = document.createElement('button');
            remove.className = 'row-action';
            remove.title = T('bookmarks.remove', 'Remove bookmark');
            remove.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
            remove.addEventListener('click', async (e) => {
                e.stopPropagation();
                try {
                    if (entry.id) await window.browserBookmarks.removeById(entry.id);
                    else await window.browserBookmarks.remove(entry.url);
                    await load();
                    render(searchEl.value);
                }
                catch (err) { window.northstarLog?.debug('bookmarks', 'remove: ' + err); }
            });
            row.appendChild(remove);

            const open = () => {
                if (!entry.url) return;
                if (entry.profile && window.tab?.openInContainer)
                    window.tab.openInContainer(entry.profile, entry.url);
                else
                    window.electronAPI.navigateActiveTab(entry.url);
            };
            row.addEventListener('click', open);
            row.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
            });
            return row;
        }

        function matches(entry, q) {
            if (!q) return true;
            return (entry.title || '').toLowerCase().includes(q) || (entry.url || '').toLowerCase().includes(q);
        }

        function section(labelText, items, isFolder) {
            const wrap = document.createElement('section');
            if (labelText) {
                const label = document.createElement('div');
                label.className = isFolder ? 'folder-label' : 'group-label';
                if (isFolder) {
                    const glyph = document.createElement('span');
                    glyph.innerHTML = FOLDER_SVG;
                    label.appendChild(glyph.firstChild);
                }
                label.append(labelText);
                const n = document.createElement('span');
                n.className = 'n';
                n.textContent = String(items.length);
                label.appendChild(n);
                wrap.appendChild(label);
            }
            const card = document.createElement('div');
            card.className = 'card';
            items.forEach(item => card.appendChild(makeRow(item)));
            wrap.appendChild(card);
            return wrap;
        }

        function render(query = '') {
            const q = query.trim().toLowerCase();
            listEl.textContent = '';
            const loose = tree.filter(e => e.type !== 'folder' && e.type !== 'divider' && matches(e, q));
            const folders = tree
                .filter(e => e.type === 'folder')
                .map(f => ({ ...f, children: (f.children || []).filter(c => c.type !== 'divider' && matches(c, q)) }))
                .filter(f => f.children.length || (!q && true));

            const total = loose.length + folders.reduce((n, f) => n + f.children.length, 0);
            countEl.textContent = total
                ? (total === 1
                    ? T('bookmarks.countOne', '1 bookmark')
                    : T('bookmarks.count', '{n} bookmarks').replace('{n}', i18n ? i18n.number(total) : total))
                : '';

            if (!total) {
                const empty = document.createElement('div');
                empty.className = 'page-empty';
                const strong = document.createElement('strong');
                strong.textContent = q
                    ? (T('bookmarks.noMatches', 'No matching bookmarks'))
                    : (T('bookmarks.empty', 'No bookmarks yet'));
                empty.append(strong, q
                    ? (T('bookmarks.noMatchesHint', 'Try a different word.'))
                    : (T('bookmarks.emptyHint', 'Press Ctrl+D, or the star in the address bar, to keep a page.')));
                listEl.appendChild(empty);
                return;
            }

            if (loose.length)
                listEl.appendChild(section(null, loose, false));
            for (const folder of folders) {
                if (!folder.children.length) continue;
                listEl.appendChild(section(folder.title || 'Folder', folder.children, true));
            }
        }

        searchEl.addEventListener('input', () => render(searchEl.value));
        window.browserBookmarks.onChanged?.(async () => { await load(); render(searchEl.value); });
        await load();
        render();
    });
})();
