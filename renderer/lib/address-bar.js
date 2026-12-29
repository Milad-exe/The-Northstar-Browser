/**
 * Browser chrome — the address bar: the field, the address it shows at rest,
 * the completion painted after the caret, and the keys that move through the
 * dropdown. What to suggest is address-suggestions.js; the dropdown itself is
 * an overlay (renderer/Suggestions, ipc/suggestions.js).
 *
 * The rest of the chrome only uses what is returned: show() when a tab's
 * address or title changes, leave() when attention goes elsewhere, close() to
 * drop the dropdown, url() and navigable().
 *
 * `ctx` (from renderer.js):
 *   els             { field, box, icon, display, ghost, live }
 *   activeTab()     index of the tab you are on
 *   isPrivate()     is that tab (or this window) private?
 *   openTabs()      the other tabs, as [{ index, url, title }]
 *   engines()       { list, id }: the search engines, and the default's id
 *   suggestSearches()  may the search engine be asked for suggestions?
 *   onUrl()         the address the bar stands for has changed
 *   win             the window (tests pass their own)
 */
(function (root, factory) {
    'use strict';
    const isNode = typeof module === 'object' && module.exports;
    const north = isNode
        ? { util: require('./util'), humanUrl: require('./display-url').humanUrl, addressSuggestions: require('./address-suggestions') }
        : root.Northstar;
    const createAddressBar = factory(north, root);
    if (isNode)
        module.exports = createAddressBar;
    root.Northstar = root.Northstar || {};
    root.Northstar.createAddressBar = createAddressBar;
})(typeof window !== 'undefined' ? window : globalThis, function (north, root) {
    'use strict';
    const { util, humanUrl } = north;
    const { createSuggester, completeSite } = north.addressSuggestions;
    // The browser's own pages, by token: 'settings/appearance' is shown as
    // northstar://settings/appearance. The new-tab page has no address.
    const INTERNAL = /^(settings|history|bookmarks)(\/|$)/i;
    // http that never leaves this machine is as safe as https.
    const SECURE = /^(https:\/\/|http:\/\/(localhost|[^/:]+\.localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?(\/|$))/i;
    const isBlank = url => !url || url === 'newtab' || url === 'home';

    /** The whole address as you would type it, for editing. */
    function fullAddress(url) {
        if (isBlank(url))
            return '';
        return INTERNAL.test(url) ? 'northstar://' + url : humanUrl(url);
    }
    /** Which mark the bar shows for a page: secure, insecure, internal, search. */
    function siteKind(url) {
        if (isBlank(url))
            return 'search';
        if (SECURE.test(url))
            return 'secure';
        if (/^http:\/\//i.test(url))
            return 'insecure';
        return INTERNAL.test(url) || /^(northstar|file|about|data|blob|chrome):/i.test(url) ? 'internal' : 'search';
    }

    return function createAddressBar(ctx) {
        const { field, box, icon, display, ghost, live } = ctx.els;
        const win = ctx.win || root;
        const log = message => win.northstarLog?.debug('address-bar', message);

        // The page the bar stands for.
        let url = '';
        let title = '';
        let tab = null;
        // What you are doing in it.
        let typing = false; // since the dropdown last closed: it may show
        let edited = false; // holds text you typed and haven't gone to; survives leaving
        let typed = '';     // that text, while rows you arrow to take its place
        let sites = [];     // sites sure enough to complete, most used first
        let rest = '';      // the completion painted after the caret
        let accepted = null; // { typed, full }: a completion taken, for Shift+Tab
        // The dropdown.
        let rows = [];
        let active = -1;
        let arrowed = false; // the field shows the active row, not what you typed
        let pressing = false; // a mouse press that is about to focus the field
        let pressedRow = false; // a press on the dropdown is being handled

        const isFocused = () => win.document.activeElement === field;
        const isCaretAtEnd = () => field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
        const moveCaretToEnd = () => field.setSelectionRange(field.value.length, field.value.length);
        const announce = (message) => { live.textContent = message; };
        const toNavigable = (text) => { const e = ctx.engines(); return util.toNavigableUrl(text, e.list, e.id); };
        const searchFor = (text) => { const e = ctx.engines(); return util.searchUrl(text, e.list, e.id); };
        /** The engine a search for `text` would use (a leading keyword picks one). */
        function engineName(text) {
            const { list, id } = ctx.engines();
            return (util.keywordEngine(text, list) || list.find(e => e.id === id) || list[0])?.name || '';
        }

        const suggester = createSuggester({
            rank: text => win.suggestions.rank(text, ctx.openTabs(), 12),
            past: (text, most) => win.browserHistory.searches(text, most),
            fetch: address => win.suggestions.remote(address),
            engine: () => ctx.engines().id,
            mayAsk: () => !ctx.isPrivate() && ctx.suggestSearches(),
            onRows: showRows,
            log,
        });

        // ── At rest ──────────────────────────────────────────────────────────
        /** What the field holds while you are elsewhere. */
        function restingValue() {
            if (isBlank(url) || INTERNAL.test(url) || /^(https?|northstar|file):/i.test(url))
                return fullAddress(url);
            return win.urlUtils?.getDomain(url) || url;
        }
        /** The site mark, and over the unfocused field the site then the page's
         *  name (its path until it has one). http:// stays: it is the warning. */
        function paint() {
            box.dataset.omni = isFocused() ? 'search' : siteKind(url);
            const parts = util.urlDisplayParts(fullAddress(url));
            const resting = !!parts && !isFocused() && !edited && field.value === fullAddress(url);
            if (resting) {
                const [scheme, host, path] = parts;
                const name = win.document.createElement('span');
                name.className = 'host';
                name.textContent = host.replace(/^www\./i, '');
                display.textContent = '';
                display.append(/^https:/i.test(scheme) ? '' : scheme, name,
                    title && !title.startsWith(host) ? ` / ${title}` : path.replace(/^\/$/, ''));
            }
            box.classList.toggle('showing-url', resting);
        }
        /** You are elsewhere: text you haven't gone to stays, else the address. */
        function settle() {
            clearCompletion();
            accepted = null;
            if (!field.value.trim())
                edited = false; // emptied and left: nothing to keep
            if (!edited)
                field.value = restingValue();
            paint();
        }
        /** The tab you are on is at `next.url`, or you are on another tab. */
        function show(next) {
            const switched = next.tab !== tab;
            const moved = (next.url || '') !== url;
            ({ tab } = next);
            title = next.title || '';
            url = next.url || '';
            ctx.onUrl();
            // The page never writes over what you are typing; text left in the
            // bar lasts until the page goes somewhere. Another tab is another bar.
            if (!switched && ((typing && isFocused()) || (edited && !moved)))
                return;
            edited = false;
            const value = isFocused() ? fullAddress(url) : restingValue();
            if (switched || field.value !== value) {
                field.value = value;
                if (isFocused())
                    field.select(); // so typing replaces it, as when you came
            }
            close();
            paint();
        }

        // ── The completion painted after the caret ───────────────────────────
        // Tab, → or End makes it real text and Shift+Tab takes that back. Enter
        // goes to it, and Shift+Enter searches for just what was typed.
        function paintCompletion(more) {
            rest = more;
            ghost.querySelector('.typed').textContent = more && field.value;
            ghost.querySelector('.rest').textContent = more;
            box.classList.toggle('has-ghost', !!more);
        }
        function clearCompletion() { paintCompletion(''); }
        function complete() {
            paintCompletion(isFocused() && isCaretAtEnd() ? completeSite(field.value, sites) : '');
            // Text too long for the field scrolls, and the completion would be
            // drawn over the wrong letters.
            if (rest && (field.scrollWidth > field.clientWidth + 1 || field.scrollLeft > 0))
                clearCompletion();
        }
        function acceptCompletion() {
            const before = field.value;
            field.value = before + rest;
            clearCompletion();
            accepted = { typed: before, full: field.value };
            moveCaretToEnd();
            suggest();
        }
        function giveBackCompletion() {
            const { typed: before, full } = accepted;
            accepted = null;
            field.value = before;
            moveCaretToEnd();
            paintCompletion(full.slice(before.length));
            suggest();
        }

        // ── The dropdown ─────────────────────────────────────────────────────
        /** Under the FIELD's box, not the input inside it. */
        function bounds() {
            const r = box.getBoundingClientRect();
            return { left: r.left, top: r.bottom + 4, width: r.width };
        }
        const dropdown = () => [bounds(), rows, active, typed, engineName(typed)];
        const redraw = () => { if (rows.length) win.suggestions.update(...dropdown()); };

        function suggest() {
            typed = field.value.trim();
            arrowed = false;
            if (typed)
                suggester.ask(typed, rest);
            else
                close();
        }
        function showRows(list) {
            if (!typing)
                return;
            // The row you are on holds still: a list without it is not taken.
            if (arrowed && !list.some(r => util.suggestionKey(r) === util.suggestionKey(rows[active])))
                return;
            active = util.reindexActive(rows, active, list);
            rows = list;
            preconnect(rows[active]);
            win.suggestions.open(...dropdown()).catch(e => log('open: ' + e));
            field.setAttribute('aria-expanded', 'true');
            if (!arrowed)
                announce(`${rows.length} suggestion${rows.length === 1 ? '' : 's'}`);
        }
        function close() {
            typing = false;
            arrowed = false;
            clearCompletion();
            suggester.stop();
            win.suggestions.close();
            rows = [];
            active = -1;
            field.setAttribute('aria-expanded', 'false');
            announce('');
        }
        /** Go to another row; the field shows it. */
        function moveTo(index) {
            active = index;
            arrowed = true;
            const row = rows[active];
            clearCompletion();
            field.value = row.url || row.query;
            preconnect(row);
            const name = row.title || row.query || row.url;
            announce(`${name}${row.url && row.url !== name ? `, ${row.url}` : ''}, ${active + 1} of ${rows.length}`);
            redraw();
        }
        /** Up or down a row, round the ends. */
        const move = step => moveTo((active + step + rows.length) % rows.length);
        /** Shift+Delete: forget a page you visited, or something you searched for. */
        function forget(row) {
            const gone = row.type === 'past-search' ? win.browserHistory.forgetSearch(row.query) : win.browserHistory.remove(row.url);
            gone.catch(e => log('forget: ' + e));
            suggester.forget(row);
            // The typed text is always a row, so one is always left.
            rows = rows.filter(r => r !== row);
            moveTo(Math.min(active, rows.length - 1));
        }

        // ── Warm connections ─────────────────────────────────────────────────
        // To the origin Enter would go to, never a path or query, and never from
        // a private tab (util.preconnectOrigin decides which rows have one).
        let warmed = '';
        function preconnect(row) {
            try {
                const origin = util.preconnectOrigin(row, new URL(searchFor('a')).origin);
                if (!origin || origin === warmed || ctx.isPrivate())
                    return;
                warmed = origin;
                win.suggestions.preconnect(origin);
            }
            catch (e) { log('preconnect: ' + e); }
        }

        // ── Going somewhere ──────────────────────────────────────────────────
        /** Close the dropdown and give up the field. */
        function leave() {
            if (!isFocused() && !rows.length)
                return;
            close();
            field.blur();
            settle();
        }
        function go(target) {
            edited = false;
            if (target) {
                win.tab.loadUrl(ctx.activeTab(), target);
                url = target; // until the page says so itself
                title = '';
                ctx.onUrl();
            }
            close();
            field.blur();
            settle();
        }
        /** Where a row leads, in a tab of its own or this one. */
        function targetOf(row) {
            const { list, id } = ctx.engines();
            return row.type === 'past-search' ? util.exactSearchUrl(row.query, list, id) : row.url || toNavigable(row.query);
        }
        /** Go to what `text` means: an address, or a search for it. */
        function commit(text) {
            const target = toNavigable(text);
            // An address you typed or picked counts as typed, which is what ranks
            // and completes it first next time. A search doesn't.
            if (/^https?:\/\//i.test(target) && (util.looksLikeUrl(text) || /^https?:\/\//i.test(text)))
                win.suggestions.typed(target)?.catch(e => log('typed: ' + e));
            go(target);
        }
        /** A row was chosen, with Enter or the mouse. */
        function pick(row) {
            if (row.type === 'switch-tab') {
                leave();
                win.tab.switch(row.tabIndex);
            }
            else if (row.url && row.profile) {
                leave();
                win.tab.openInContainer(row.profile, row.url);
            }
            else if (row.type === 'past-search')
                go(targetOf(row));
            else
                commit(row.url || row.query);
        }
        function enter(e) {
            const row = rows[active];
            const text = field.value.trim();
            const shiftOnly = e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
            if (shiftOnly && rest && (!row || row.completion))
                return go(searchFor(text));
            if (e.altKey || (shiftOnly && row?.type !== 'switch-tab')) {
                const target = row ? targetOf(row) : toNavigable(text);
                if (!target)
                    return;
                // As private as the tab you are on (ipc/bookmarks.js).
                if (e.altKey) win.browserBookmarks.openInNewTab(target, true, true);
                else win.browserBookmarks.openInNewWindow(target);
                edited = false; // it went there, so this bar is this page's again
                close();
                field.blur();
                settle();
            }
            else if (e.ctrlKey || e.metaKey) {
                // A bare word becomes www.word.com.
                if (text)
                    commit(/[\s./:]/.test(text) ? text : `www.${text}.com`);
            }
            else if (row)
                pick(row);
            else if (text)
                commit(text + rest);
        }
        function escape() {
            if (rows.length) {
                // A row's address was in the field: what you typed comes back.
                if (arrowed) {
                    field.value = typed;
                    moveCaretToEnd();
                }
                close();
                return;
            }
            // Again: the page's own address, still focused.
            edited = false;
            accepted = null;
            close();
            field.value = fullAddress(url);
            field.select();
            paint();
        }
        /** Handle a key; true when it was the bar's to handle. */
        function key(e) {
            switch (e.key) {
                case 'Tab':
                    if (!e.shiftKey && rest)
                        acceptCompletion();
                    else if (e.shiftKey && accepted && field.value === accepted.full)
                        giveBackCompletion();
                    else if (rows.length)
                        move(e.shiftKey ? -1 : 1);
                    else
                        return false;
                    return true;
                case 'ArrowRight':
                case 'End':
                    if (!rest || !isCaretAtEnd())
                        return false;
                    acceptCompletion();
                    return true;
                case 'ArrowLeft':
                case 'Home':
                    clearCompletion();
                    return false;
                case 'ArrowDown':
                case 'ArrowUp':
                    if (!rows.length)
                        return false;
                    move(e.key === 'ArrowDown' ? 1 : -1);
                    return true;
                case 'Delete':
                    if (!e.shiftKey || !['history', 'past-search'].includes(rows[active]?.type))
                        return false;
                    forget(rows[active]);
                    return true;
                case 'Escape':
                    escape();
                    return true;
                case 'Enter':
                    enter(e);
                    return true;
                default:
                    return false;
            }
        }

        // ── Events ───────────────────────────────────────────────────────────
        function onFocus() {
            clearCompletion();
            paint();
            preconnect({ type: 'action' }); // the search engine is the likeliest target
            win.suggestions.sites()
                .then((list) => { if (Array.isArray(list)) sites = list; })
                .catch(e => log('sites: ' + e));
            if (typing)
                suggest();
            else if (edited)
                field.select();
            else {
                if (field.value !== fullAddress(url))
                    field.value = fullAddress(url);
                if (!pressing)
                    field.select();
            }
        }
        /** The address of what was dropped: a file, a link, or text. */
        function dropped(data) {
            if (data.files?.[0]) {
                const p = win.urlUtils?.getPathForFile?.(data.files[0]) || '';
                return p && 'file:///' + encodeURI(p.replace(/\\/g, '/').replace(/^\/+/, ''));
            }
            const link = data.getData('text/uri-list').split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
            return link || data.getData('text/plain').trim();
        }
        function openSiteInfo() {
            const r = icon.getBoundingClientRect();
            win.siteInfo.open({ left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) });
        }
        const hasSiteInfo = () => ['secure', 'insecure'].includes(box.dataset.omni);

        function init() {
            // The dropdown is a renderer process (~23 MB), so it is made when the
            // bar is first used, not at startup.
            field.addEventListener('focus', () => { win.suggestions.warm().catch(e => log('warm: ' + e)); }, { once: true });
            field.addEventListener('focus', onFocus);
            field.addEventListener('blur', () => {
                pressing = false;
                settle();
                // Not at once: a press on a row takes the focus before it lands.
                setTimeout(() => { if (!pressedRow && !isFocused()) close(); }, 400);
            });
            field.addEventListener('input', (e) => {
                typing = true;
                edited = true;
                accepted = null;
                // Only when adding text: completing after a deletion would bring
                // back what you just removed.
                if (e.inputType?.startsWith('insert')) complete();
                else clearCompletion();
                suggest();
            });
            field.addEventListener('keydown', (e) => {
                // Enter and the arrows belong to an input method while it composes.
                if (!e.isComposing && key(e))
                    e.preventDefault();
            });
            // A click into the bar selects it all, so typing replaces it; a drag
            // selects what it crossed. Which one it was is known on the way up.
            field.addEventListener('mousedown', (e) => { pressing = e.button === 0 && !isFocused(); });
            field.addEventListener('mouseup', () => {
                if (pressing && field.selectionStart === field.selectionEnd)
                    field.select();
                pressing = false;
                setTimeout(clearCompletion, 0); // the caret may have moved
            });
            // The right-click menu takes the dropdown's place.
            field.addEventListener('contextmenu', close);
            box.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
            box.addEventListener('drop', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const text = dropped(e.dataTransfer);
                if (text)
                    commit(text);
            });
            icon.addEventListener('mousedown', (e) => {
                if (!hasSiteInfo())
                    return;
                e.preventDefault();
                e.stopPropagation();
                openSiteInfo();
            });
            // From the keyboard, or the page panel's row (a mouse was handled above).
            icon.addEventListener('click', (e) => { if (e.detail === 0 && hasSiteInfo()) openSiteInfo(); });
            win.addEventListener('resize', redraw);
            win.addEventListener('scroll', redraw, true);

            // The dropdown was just made, which can take the focus from the field.
            win.suggestions.onCreated(() => { if (typing) field.focus(); });
            win.suggestions.onSelected((row) => { if (row) pick(row); });
            win.suggestions.onPointerDown(() => {
                pressedRow = true;
                setTimeout(() => { pressedRow = false; }, 350);
            });
            // The pointer moves the one selection, so Enter goes where it is.
            win.suggestions.onHover((index) => { if (rows[index]) active = index; });
            win.contentInteraction?.onClicked(leave);
            win.electronAPI?.onPasteAndGo?.((text) => { if (text) commit(text); });
            // Ctrl+L, or a new tab. A new tab asks more than once, as its page
            // can take the focus back: text already begun is left alone.
            win.electronAPI?.onFocusAddressBar?.(() => {
                if (typing && isFocused())
                    return;
                field.focus();
                field.select();
            });
        }
        return { init, show, leave, close, navigable: toNavigable, url: () => url };
    };
});
