// the address field itself: what it shows, inline completion and keyboard handling
// the rows come from address-suggestions.js, the dropdown is its own view (renderer/Suggestions)
// ctx.isPrivate() covers a private tab in a normal window too, `win` is only passed in by tests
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
    // our own pages, 'settings/appearance' shows up as northstar://settings/appearance
    const INTERNAL = /^(settings|history|bookmarks)(\/|$)/i;
    // http to localhost is as safe as https
    const SECURE = /^(https:\/\/|http:\/\/(localhost|[^/:]+\.localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?(\/|$))/i;
    const isBlank = url => !url || url === 'newtab' || url === 'home';

    // for editing
    function fullAddress(url) {
        if (isBlank(url))
            return '';
        return INTERNAL.test(url) ? 'northstar://' + url : humanUrl(url);
    }
    // decides which icon to show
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

        // url of the current page
        let url = '';
        let title = '';
        let tab = null;
        let typing = false; // reset when the dropdown closes, it can only open while this is set
        let edited = false; // has text you typed but didn't open yet, stays when you leave the field
        let typed = '';     // what you typed, kept while arrowing through rows
        let sites = [];     // hosts we can complete, most used first
        let rest = '';      // the greyed out completion after the caret
        let accepted = null; // { typed, full }, so Shift+Tab can undo a completion
        let rows = [];
        let active = -1;
        let arrowed = false; // the field shows the selected row instead of the typed text
        let pressing = false; // mousedown happened, focus is about to follow
        let pressedRow = false;

        const isFocused = () => win.document.activeElement === field;
        const isCaretAtEnd = () => field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
        const moveCaretToEnd = () => field.setSelectionRange(field.value.length, field.value.length);
        const announce = (message) => { live.textContent = message; };
        const toNavigable = (text) => { const e = ctx.engines(); return util.toNavigableUrl(text, e.list, e.id); };
        const searchFor = (text) => { const e = ctx.engines(); return util.searchUrl(text, e.list, e.id); };
        // a leading keyword can pick another engine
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

        // what the field contains while it's not focused
        function restingValue() {
            if (isBlank(url) || INTERNAL.test(url) || /^(https?|northstar|file):/i.test(url))
                return fullAddress(url);
            return win.urlUtils?.getDomain(url) || url;
        }
        // shows the site and page name while not focused
        // keeps http:// visible as a warning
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
        // unopened text stays, otherwise show the address again
        function settle() {
            clearCompletion();
            accepted = null;
            if (!field.value.trim())
                edited = false; // left empty, so nothing to keep
            if (!edited)
                field.value = restingValue();
            paint();
        }
        // called on navigation and on tab switch
        function show(next) {
            const switched = next.tab !== tab;
            const moved = (next.url || '') !== url;
            ({ tab } = next);
            title = next.title || '';
            url = next.url || '';
            ctx.onUrl();
            // don't overwrite what's being typed
            // leftover text stays until the page navigates or you switch tabs
            if (!switched && ((typing && isFocused()) || (edited && !moved)))
                return;
            edited = false;
            const value = isFocused() ? fullAddress(url) : restingValue();
            if (switched || field.value !== value) {
                field.value = value;
                if (isFocused())
                    field.select(); // so typing replaces it
            }
            close();
            paint();
        }

        function paintCompletion(more) {
            rest = more;
            ghost.querySelector('.typed').textContent = more && field.value;
            ghost.querySelector('.rest').textContent = more;
            box.classList.toggle('has-ghost', !!more);
        }
        function clearCompletion() { paintCompletion(''); }
        function complete() {
            paintCompletion(isFocused() && isCaretAtEnd() ? completeSite(field.value, sites) : '');
            // if the text scrolls, the completion would be drawn in the wrong place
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

        // measured from the box, not the input inside it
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
            // the selected row has to stay, so skip a list that doesn't have it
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
        // wraps around
        const move = step => moveTo((active + step + rows.length) % rows.length);
        // Shift+Delete, for history and past searches
        function forget(row) {
            const gone = row.type === 'past-search' ? win.browserHistory.forgetSearch(row.query) : win.browserHistory.remove(row.url);
            gone.catch(e => log('forget: ' + e));
            suggester.forget(row);
            // the typed text is always a row, so there's always one left
            rows = rows.filter(r => r !== row);
            moveTo(Math.min(active, rows.length - 1));
        }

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
                url = target; // until the page reports its own
                title = '';
                ctx.onUrl();
            }
            close();
            field.blur();
            settle();
        }
        function targetOf(row) {
            const { list, id } = ctx.engines();
            return row.type === 'past-search' ? util.exactSearchUrl(row.query, list, id) : row.url || toNavigable(row.query);
        }
        // opens it, or searches for it
        function commit(text) {
            const target = toNavigable(text);
            // typed addresses rank higher next time, searches don't count
            if (/^https?:\/\//i.test(target) && (util.looksLikeUrl(text) || /^https?:\/\//i.test(text)))
                win.suggestions.typed(target)?.catch(e => log('typed: ' + e));
            go(target);
        }
        // Enter or a click on a row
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
                // private if the current tab is, see ipc/bookmarks.js
                if (e.altKey) win.browserBookmarks.openInNewTab(target, true, true);
                else win.browserBookmarks.openInNewWindow(target);
                edited = false;
                close();
                field.blur();
                settle();
            }
            else if (e.ctrlKey || e.metaKey) {
                // Ctrl+Enter, "word" -> www.word.com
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
                // bring back the typed text first
                if (arrowed) {
                    field.value = typed;
                    moveCaretToEnd();
                }
                close();
                return;
            }
            // second Escape, back to the page's address
            edited = false;
            accepted = null;
            close();
            field.value = fullAddress(url);
            field.select();
            paint();
        }
        // returns true if it handled the key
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

        function onFocus() {
            clearCompletion();
            paint();
            preconnect({ type: 'action' }); // a search is the most likely thing to happen next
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
        // a file, a link or plain text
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
            // the dropdown is its own process (~23 MB), so don't create it at startup
            field.addEventListener('focus', () => { win.suggestions.warm().catch(e => log('warm: ' + e)); }, { once: true });
            field.addEventListener('focus', onFocus);
            field.addEventListener('blur', () => {
                pressing = false;
                settle();
                // wait a bit, clicking a row takes the focus before the click lands
                setTimeout(() => { if (!pressedRow && !isFocused()) close(); }, 400);
            });
            field.addEventListener('input', (e) => {
                typing = true;
                edited = true;
                accepted = null;
                // not after deleting, it would add back what you just removed
                if (e.inputType?.startsWith('insert')) complete();
                else clearCompletion();
                suggest();
            });
            field.addEventListener('keydown', (e) => {
                // while composing, Enter and the arrows belong to the IME
                if (!e.isComposing && key(e))
                    e.preventDefault();
            });
            // a click selects everything and a drag only part of it, can't tell which until mouseup
            field.addEventListener('mousedown', (e) => { pressing = e.button === 0 && !isFocused(); });
            field.addEventListener('mouseup', () => {
                if (pressing && field.selectionStart === field.selectionEnd)
                    field.select();
                pressing = false;
                setTimeout(clearCompletion, 0); // the caret may have moved
            });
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
            // detail is 0 for the keyboard or a scripted click, the mouse is handled above
            icon.addEventListener('click', (e) => { if (e.detail === 0 && hasSiteInfo()) openSiteInfo(); });
            win.addEventListener('resize', redraw);
            win.addEventListener('scroll', redraw, true);

            // creating the dropdown can take the focus
            win.suggestions.onCreated(() => { if (typing) field.focus(); });
            win.suggestions.onSelected((row) => { if (row) pick(row); });
            win.suggestions.onPointerDown(() => {
                pressedRow = true;
                setTimeout(() => { pressedRow = false; }, 350);
            });
            // so Enter opens the row under the pointer
            win.suggestions.onHover((index) => { if (rows[index]) active = index; });
            win.contentInteraction?.onClicked(leave);
            win.electronAPI?.onPasteAndGo?.((text) => { if (text) commit(text); });
            // Ctrl+L or a new tab
            // a new tab asks more than once since its page can take the focus back, so don't
            // clear text that's already there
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
