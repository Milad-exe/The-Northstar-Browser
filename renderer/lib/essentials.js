/**
 * Browser chrome — Essentials: the pinned favourites at the top of the
 * sidebar, per profile. An Essential IS a tab; its tile is how you reach it.
 *
 * Split out of renderer/renderer.js. Classic script, no bundler: it registers
 * a factory on `window.Northstar` that renderer.js calls before its init
 * sequence (CLAUDE.md invariant 2); `init()` runs in that sequence.
 *
 * `ctx` (from renderer.js):
 *   tabs                         the chrome's Map: tab index → tab button
 *   paintCachedFavicon(img, url) shared chrome helpers
 *   paintEssentialSound(tile, kind)
 *   openCtxMenu(x, y, rows)
 *   openEmojiPicker(x, y, onPick, allowNone)
 *   promptForText(title, value, onSave)
 *   addCurrentTab()              make the tab you are in an Essential
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createEssentials = function createEssentials(ctx) {
        const { tabs, paintCachedFavicon, paintEssentialSound, openCtxMenu, openEmojiPicker, promptForText, addCurrentTab } = ctx;
        let refreshIcon = () => {};
        function init() {
            const grid = document.getElementById('essentials');
            if (!grid)
                return;
            let live = [];
            // Main says which Essentials currently own a tab, and which one you
            // are looking at — the tile is the tab, so it shows its own state.
            // Kept, because a re-render builds new tiles that need it again.
            const paintTabs = () => {
                const byKey = new Map(live.map(x => [x.key, x]));
                for (const tile of grid.querySelectorAll('.essential-tile')) {
                    const state = byKey.get(tile.dataset.key || '');
                    tile.classList.toggle('has-tab', !!state);
                    tile.classList.toggle('is-active', !!state?.active);
                    tile.dataset.tabIndex = state ? String(state.index) : '';
                    // Re-draw its sound state now the tile knows its tab.
                    paintEssentialSound(tile, state ? (tabs.get(state.index)?._indicator || null) : null);
                }
            };
            // The selected tile is outlined in its site's own colour.
            const paintBrand = (tile, img) => {
                try {
                    const c = Object.assign(document.createElement('canvas'), { width: 16, height: 16 }).getContext('2d');
                    c.drawImage(img, 0, 0, 16, 16);
                    const color = root.Northstar.util.brandColor(c.getImageData(0, 0, 16, 16).data);
                    if (color) tile.style.setProperty('--brand', color);
                }
                catch (e) { window.northstarLog?.debug('renderer', 'essential brand: ' + e); }
            };
            const paintIcon = (tile, url) => {
                const fallback = tile.querySelector('.ess-fallback');
                const img = document.createElement('img');
                img.style.display = 'none';
                img.addEventListener('load', () => { img.style.display = ''; fallback.style.display = 'none'; paintBrand(tile, img); });
                paintCachedFavicon(img, url);
                tile.prepend(img);
            };
            // A site opened for the first time only gets its icon now.
            refreshIcon = (index) => setTimeout(() => {
                const tile = grid.querySelector(`.essential-tile[data-tab-index="${index}"]`);
                if (tile && !tile.querySelector('img, .ess-icon')) paintIcon(tile, tile.dataset.key.split('|')[0]);
            }, 800);
            const slot = () => {
                const el = document.createElement('button');
                el.className = 'ess-slot';
                const v = root.Northstar.i18n?.t('chrome.addEssential');
                el.title = (!v || v === 'chrome.addEssential') ? 'Add this tab to Essentials' : v;
                el.setAttribute('aria-label', el.title);
                el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path transform="translate(-2.2 3.2) scale(.9)" d="M12 16.2L12 21.17M9.68 2.05L14.32 2.05A2.16 2.16 0 0 1 16.48 4.21L16.48 6.21C16.48 7.18 14.54 7.07 14.54 8.26L14.54 9.34C14.54 11.28 18.64 11.61 18.64 13.77L18.64 15.2Q18.64 16.2 17.64 16.2L6.36 16.2Q5.36 16.2 5.36 15.2L5.36 13.77C5.36 11.61 9.46 11.28 9.46 9.34L9.46 8.26C9.46 7.07 7.52 7.18 7.52 6.21L7.52 4.21A2.16 2.16 0 0 1 9.68 2.05Z"/><path d="M20 1.8L20 8.2M16.8 5L23.2 5"/></svg>';
                el.addEventListener('click', addCurrentTab);
                return el;
            };
            const render = async () => {
                let items = [];
                try { items = (await window.essentials.list()) || []; }
                catch (e) { window.northstarLog?.debug('renderer', 'render: ' + e); }
                grid.innerHTML = '';
                grid.classList.toggle('is-many', items.length > 4);
                for (const item of items) {
                    const tile = document.createElement('button');
                    tile.className = 'essential-tile';
                    tile.dataset.key = `${item.url}|${item.profile || ''}`;
                    tile.title = item.title || item.url;
                    let letter = '•';
                    try { letter = new URL(item.url).hostname.replace(/^www\./, '').charAt(0).toUpperCase(); }
                    catch (e) { window.northstarLog?.debug('renderer', 'render: ' + e); }
                    const fallback = document.createElement('span');
                    fallback.className = 'ess-fallback';
                    // An IP or a bare host has no initial worth showing: the globe.
                    if (/^[A-Z]$/.test(letter)) fallback.textContent = letter;
                    else fallback.classList.add('globe');
                    if (item.icon) {
                        // A pinned icon overrides the site's favicon and never
                        // changes when the site's does.
                        fallback.textContent = item.icon;
                        fallback.classList.remove('globe');
                        fallback.classList.add('ess-icon');
                        tile.appendChild(fallback);
                    }
                    else {
                        tile.appendChild(fallback);
                        paintIcon(tile, item.url);
                    }
                    const removeBtn = document.createElement('button');
                    removeBtn.className = 'ess-remove';
                    removeBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
                    /* ✕ means the same on every kind of tab: close the PAGE. On an
                       Essential that closes its tab and keeps the tile, ready to
                       open fresh; removing the Essential is in its menu. Shown
                       only while the Essential has a tab to close. */
                    removeBtn.setAttribute('aria-label', 'Close');
                    removeBtn.title = 'Close';
                    removeBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (tile.dataset.tabIndex) window.tab.remove(Number(tile.dataset.tabIndex));
                    });
                    tile.appendChild(removeBtn);
                    // Click: focus an already-open tab of this site, else open one
                    // (profile-bound essentials reopen in their profile).
                    // An Essential IS a tab. Clicking it lands you in its tab —
                    // wherever you had browsed to inside it — and opens that tab
                    // only if it does not have one yet. It used to hunt for any
                    // tab on the same ORIGIN and otherwise spawn a new tab, so
                    // an Essential you had browsed away from opened a second
                    // copy of itself.
                    tile.addEventListener('click', () => {
                        window.essentials.open(item.url, item.profile || null);
                    });
                    // Middle-click closes its page, as on any tab.
                    tile.addEventListener('auxclick', (e) => {
                        if (e.button !== 1 || !tile.dataset.tabIndex) return;
                        e.preventDefault();
                        window.tab.remove(Number(tile.dataset.tabIndex));
                    });
                    // Essentials get their own menu — "Remove from Essentials"
                    // rather than the tab strip's unpin.
                    tile.addEventListener('contextmenu', (ev) => {
                        ev.preventDefault(); ev.stopPropagation();
                        let homeHost = item.home || item.url;
                        try { homeHost = new URL(item.home || item.url).hostname.replace(/^www\./, ''); }
                        catch (e) { window.northstarLog?.debug('renderer', 'essential menu: ' + e); }
                        const open = tile.dataset.tabIndex ? Number(tile.dataset.tabIndex) : null;
                        // The tab's own state: the tile shows it only while sound plays.
                        const muted = open !== null && tabs.get(open)?.dataset.muted === '1';
                        openCtxMenu(ev.clientX, ev.clientY, [
                            [`Go back to ${homeHost}`, () => window.essentials.goHome(item.url, item.profile || null)],
                            // The page its tab is on, so only while it has one.
                            ['Use this page as its page', () => window.essentials.setHome(item.url, item.profile || null, null), '', { disabled: open === null }],
                            ['Set its page…', () => {
                                const current = item.home || item.url;
                                promptForText('Page to go back to', current, (v) => {
                                    if (v && v !== current)
                                        window.essentials.setHome(item.url, item.profile || null, v);
                                });
                            }],
                            ['sep'],
                            ['Open in a new tab', () => (item.profile ? window.tab.openInContainer(item.profile, item.url)
                                : window.browserBookmarks.openInNewTab(item.url, true))],
                            /* Renaming is cosmetic — the url stays the identity key, so
                               a tile can be called "Mail" without re-pointing it or
                               orphaning the tab it owns. */
                            ['Rename…', () => {
                                const current = item.title || item.url;
                                promptForText('Name for this essential', current, (v) => {
                                    if (v != null && v !== current)
                                        window.essentials.rename(item.url, item.profile || null, v);
                                });
                            }],
                            ['Change icon…', () => openEmojiPicker(ev.clientX, ev.clientY,
                                (emo) => window.essentials.setIcon(item.url, item.profile || null, emo), true)],
                            ['Bookmark', () => window.browserBookmarks.add(item.url, item.title || '')],
                            ...(open !== null ? [['sep'],
                                [muted ? 'Unmute' : 'Mute', () => window.tab.toggleMute(open), '', { glyph: muted ? 'unmute' : 'mute' }],
                                ['Close', () => window.tab.remove(open), '', { glyph: 'close' }]] : []),
                            ['sep'],
                            ['Remove from Essentials', () => window.essentials.remove(item.url, item.profile || null)], // re-addable: neutral
                        ]);
                    });
                    grid.appendChild(tile);
                }
                if (!window.northstarPrivate?.isPrivateWindowSync?.() && items.length && items.length % (items.length > 4 ? 3 : 2)) grid.appendChild(slot());
                paintTabs();
            };
            render();
            try {
                window.essentials.onTabs?.((list) => {
                    live = list || [];
                    paintTabs();
                    /* An Essential IS its tile — it does not also get a row in
                       the strip below. Two entries for one thing meant the strip
                       filled with the pages you had pinned precisely so they
                       would stop taking up room in it, and closing the row left
                       a tile claiming a tab that was gone. The view is a real
                       tab in every other respect; the tile is how you reach it. */
                    const owned = new Set(live.map(x => x.index));
                    for (const [index, btn] of tabs)
                        btn.classList.toggle('is-essential', owned.has(index));
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'essential tabs: ' + e); }
            try { window.essentials.onChanged(render); }
            catch (e) { window.northstarLog?.debug('renderer', 'render: ' + e); }
        }
        return { init, refreshIcon: (index) => refreshIcon(index) };
    };
})(typeof window !== 'undefined' ? window : globalThis);
