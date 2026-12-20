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
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createEssentials = function createEssentials(ctx) {
        const { tabs, paintCachedFavicon, paintEssentialSound, openCtxMenu, openEmojiPicker, promptForText } = ctx;
        function init() {
            const grid = document.getElementById('essentials');
            if (!grid)
                return;
            const render = async () => {
                let items = [];
                try { items = (await window.essentials.list()) || []; }
                catch (e) { window.northstarLog?.debug('renderer', 'render: ' + e); }
                grid.innerHTML = '';
                for (const it of items) {
                    const tile = document.createElement('button');
                    tile.className = 'essential-tile';
                    tile.dataset.key = `${it.url}|${it.profile || ''}`;
                    tile.title = it.title || it.url;
                    let letter = '•';
                    try { letter = new URL(it.url).hostname.replace(/^www\./, '').charAt(0).toUpperCase(); }
                    catch (e) { window.northstarLog?.debug('renderer', 'render: ' + e); }
                    const fb = document.createElement('span');
                    fb.className = 'ess-fallback';
                    // An IP or a bare host has no initial worth showing: the globe.
                    if (/^[A-Z]$/.test(letter)) fb.textContent = letter;
                    else fb.classList.add('globe');
                    if (it.icon) {
                        // A pinned icon overrides the site's favicon and never
                        // changes when the site's does.
                        fb.textContent = it.icon;
                        fb.classList.remove('globe');
                        fb.classList.add('ess-icon');
                        tile.appendChild(fb);
                    }
                    else {
                        const img = document.createElement('img');
                        img.style.display = 'none';
                        img.addEventListener('load', () => { img.style.display = ''; fb.style.display = 'none'; });
                        paintCachedFavicon(img, it.url);
                        tile.appendChild(img);
                        tile.appendChild(fb);
                    }
                    const rm = document.createElement('button');
                    rm.className = 'ess-remove';
                    rm.innerHTML = '<svg width="12" height="12" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z"/></svg>';
                    /* ✕ means the same on every kind of tab: close the PAGE. On an
                       Essential that closes its tab and keeps the tile, ready to
                       open fresh; removing the Essential is in its menu. Shown
                       only while the Essential has a tab to close. */
                    rm.setAttribute('aria-label', 'Close');
                    rm.title = 'Close';
                    rm.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (tile.dataset.tabIndex) window.tab.remove(Number(tile.dataset.tabIndex));
                    });
                    tile.appendChild(rm);
                    // Click: focus an already-open tab of this site, else open one
                    // (profile-bound essentials reopen in their profile).
                    // An Essential IS a tab. Clicking it lands you in its tab —
                    // wherever you had browsed to inside it — and opens that tab
                    // only if it does not have one yet. It used to hunt for any
                    // tab on the same ORIGIN and otherwise spawn a new tab, so
                    // an Essential you had browsed away from opened a second
                    // copy of itself.
                    tile.addEventListener('click', () => {
                        window.essentials.open(it.url, it.profile || null);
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
                        let homeHost = it.home || it.url;
                        try { homeHost = new URL(it.home || it.url).hostname.replace(/^www\./, ''); }
                        catch (e) { window.northstarLog?.debug('renderer', 'essential menu: ' + e); }
                        openCtxMenu(ev.clientX, ev.clientY, [
                            [`Go back to ${homeHost}`, () => window.essentials.goHome(it.url, it.profile || null)],
                            ['Use this page as its page', () => window.essentials.setHome(it.url, it.profile || null, null)],
                            ['Set its page…', () => {
                                const current = it.home || it.url;
                                promptForText('Page to go back to', current, (v) => {
                                    if (v && v !== current)
                                        window.essentials.setHome(it.url, it.profile || null, v);
                                });
                            }],
                            ['sep'],
                            ['Open in a new tab', () => window.browserBookmarks.openInNewTab(it.url, true)],
                            /* Renaming is cosmetic — the url stays the identity key, so
                               a tile can be called "Mail" without re-pointing it or
                               orphaning the tab it owns. */
                            ['Rename…', () => {
                                const current = it.title || it.url;
                                promptForText('Name for this essential', current, (v) => {
                                    if (v != null && v !== current)
                                        window.essentials.rename(it.url, it.profile || null, v);
                                });
                            }],
                            ['Change icon…', () => openEmojiPicker(ev.clientX, ev.clientY,
                                (emo) => window.essentials.setIcon(it.url, it.profile || null, emo), true)],
                            ['Bookmark…', () => window.browserBookmarks.add(it.url, it.title || '')],
                            ...(tile.dataset.tabIndex ? [['sep'],
                                [tile.classList.contains('is-muted') ? 'Unmute' : 'Mute', () => window.tab.toggleMute(Number(tile.dataset.tabIndex)), '', { glyph: tile.classList.contains('is-muted') ? 'unmute' : 'mute' }],
                                ['Close', () => window.tab.remove(Number(tile.dataset.tabIndex)), '', { glyph: 'close' }]] : []),
                            ['sep'],
                            ['Remove from Essentials', () => window.essentials.remove(it.url, it.profile || null)], // re-addable: neutral
                        ]);
                    });
                    grid.appendChild(tile);
                }
            };
            render();
            // Main says which Essentials currently own a tab, and which one you
            // are looking at — the tile is the tab, so it shows its own state.
            try {
                window.essentials.onTabs?.((live) => {
                    const byKey = new Map((live || []).map(x => [x.key, x]));
                    for (const tile of grid.querySelectorAll('.essential-tile')) {
                        const state = byKey.get(tile.dataset.key || '');
                        tile.classList.toggle('has-tab', !!state);
                        tile.classList.toggle('is-active', !!state?.active);
                        tile.dataset.tabIndex = state ? String(state.index) : '';
                        // Re-draw its sound state now the tile knows its tab.
                        paintEssentialSound(tile, state ? (tabs.get(state.index)?._indicator || null) : null);
                    }
                    /* An Essential IS its tile — it does not also get a row in
                       the strip below. Two entries for one thing meant the strip
                       filled with the pages you had pinned precisely so they
                       would stop taking up room in it, and closing the row left
                       a tile claiming a tab that was gone. The view is a real
                       tab in every other respect; the tile is how you reach it. */
                    const owned = new Set((live || []).map(x => x.index));
                    for (const [index, btn] of tabs)
                        btn.classList.toggle('is-essential', owned.has(index));
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'essential tabs: ' + e); }
            try { window.essentials.onChanged(render); }
            catch (e) { window.northstarLog?.debug('renderer', 'render: ' + e); }
        }
        return { init };
    };
})(typeof window !== 'undefined' ? window : globalThis);
