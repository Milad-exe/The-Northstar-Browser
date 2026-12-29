'use strict';
// local suggestions only, Enter opens in this tab
// Ctrl or middle-click opens in the background, Shift+click in a new tab
(() => {
    const util = window.Northstar.util;
    const translate = (k, f) => {
        try { const v = window.Northstar?.i18n?.t(k); return (v && v !== k) ? v : f; }
        catch (e) { return f; }
    };
    try {
        window.Northstar.i18n.init(window.northstarI18n?.getSync()
            || (window.northstarSettings?.getSync() || {}).i18n || {});
        window.Northstar.i18n.apply(document);
    }
    catch (e) { /* the html has the English text */ }

    // set by main: `private` hides the history, `tabs` is the tab search (Ctrl+Shift+A)
    // and closes itself when done
    const FLAGS = location.hash.replace(/^#/, '').split(',');
    const PRIVATE = FLAGS.includes('private');
    // otherwise it looks just like a normal one
    if (PRIVATE) {
        const note = document.getElementById('private-note');
        if (note) note.hidden = false;
    }
    const TABS = FLAGS.includes('tabs');
    const settings = (() => { try { return window.northstarSettings?.getSync() || {}; } catch (e) { return {}; } })();
    const engines = Array.isArray(settings.engines) ? settings.engines : [];
    const defEngine = settings.searchEngine || 'google';
    const log = (msg) => { try { window.northstarLog?.debug('newtab', msg); } catch (e) { /* no logger */ } };

    function open(url, ev) {
        if (!url)
            return;
        const bg = ev && (ev.ctrlKey || ev.metaKey || ev.button === 1);
        const fg = ev && ev.shiftKey;
        if ((bg || fg) && window.browserBookmarks?.openInNewTab) {
            window.browserBookmarks.openInNewTab(url, !!fg && !bg, true);
            return;
        }
        // a page can't open northstar:// itself, so main does it
        if (/^northstar:/i.test(url) && window.electronAPI?.navigateActiveTab) {
            window.electronAPI.navigateActiveTab(url);
            return;
        }
        window.location.assign(url);
    }
    function makeOpenable(el, url) {
        el.addEventListener('click', (e) => open(url, e));
        el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); open(url, e); } });
        el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); }); // no autoscroll
    }

    const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
    function favicon(url) {
        const host = hostOf(url);
        const faviconEl = document.createElement('span');
        faviconEl.className = 'ntp-fav ntp-fav-globe';
        faviconEl.setAttribute('aria-hidden', 'true');
        if (host && window.faviconCache?.get) {
            window.faviconCache.get(host).then((data) => {
                if (!data) return;
                const img = document.createElement('img');
                img.className = 'ntp-fav ntp-fav-img';
                img.alt = '';
                img.src = data;
                faviconEl.replaceWith(img);
            }).catch((e) => log('favicon: ' + e));
        }
        return faviconEl;
    }

    function rowIcon(r) {
        const img = document.createElement('img');
        img.className = 'ntp-glyph';
        img.alt = '';
        const icons = window.Northstar.rowIcons || {};
        img.src = r.kind === 'cmd' ? icons.cmd : r.kind === 'session' ? icons.stack : r.kind === 'archived' ? icons.archive : r.kind === 'tab' ? icons.tab : r.kind === 'bookmark' ? icons.bkmk : (r.kind === 'history' || r.kind === 'search') ? icons.hist : icons.globe;
        const host = (r.kind === 'cmd' || r.kind === 'session' || r.kind === 'search') ? '' : hostOf(r.url);
        if (host && window.faviconCache?.get) {
            window.faviconCache.get(host).then((data) => { if (data) img.src = data; })
                .catch((e) => log('favicon: ' + e));
        }
        return img;
    }

    const flatBookmarks = (items, out = []) => {
        for (const it of items || []) {
            if (!it) continue;
            if (it.url) out.push({ url: it.url, title: it.title || '' });
            if (Array.isArray(it.children)) flatBookmarks(it.children, out);
        }
        return out;
    };
    let bookmarks = [];
    let openTabs = [];
    let commands = [];
    let shelf = { archive: [], sessions: [] };
    async function loadBookmarks() {
        try { bookmarks = flatBookmarks(await window.browserBookmarks?.getAll?.()); }
        catch (e) { log('bookmarks: ' + e); bookmarks = []; }
    }
    async function loadCommands() {
        try { commands = (await window.tab?.listCommands?.()) || []; }
        catch (e) { log('commands: ' + e); commands = []; }
    }
    async function loadShelf() {
        try { shelf = (await window.tab?.shelfList?.()) || { archive: [], sessions: [] }; }
        catch (e) { log('shelf: ' + e); shelf = { archive: [], sessions: [] }; }
    }
    async function loadOpenTabs() {
        try { openTabs = (await window.tab?.listOpen?.()) || []; }
        catch (e) { log('open tabs: ' + e); openTabs = []; }
    }

    const input = document.getElementById('q');
    const form = document.getElementById('omni');
    const box = document.getElementById('suggest');
    let rows = [];
    let activeKey = null;   // a rowKey and not an index, so it stays put when rows arrive
    // two tabs can have the same url, so use the tab's index
    const rowKey = (r) => (r.kind === 'tab' ? 'tab:' + r.index : r.kind === 'cmd' ? 'cmd:' + r.id
        : (r.kind === 'archived' || r.kind === 'session') ? 'shelf:' + r.id : r.url);
    let mode = null;        // a MODES key, or null
    let seq = 0;            // so late answers can be dropped

    const IS_MAC = /Mac/i.test(navigator.platform || '');
    function keyHint(acc) {
        if (!acc) return '';
        return String(acc).replace(/CmdOrCtrl/g, IS_MAC ? 'Cmd' : 'Ctrl').replace(/Escape$/, 'Esc').replace(/Plus$/, '+');
    }
    const KIND_LABEL = {
        tab: () => translate('ntp.switchTab', 'Switch to tab'),
        bookmark: () => translate('ntp.bookmark', 'Bookmark'),
        history: () => translate('ntp.history', 'History'),
    };
    function activeIndex() {
        return rows.findIndex(r => rowKey(r) === activeKey);
    }
    function render() {
        box.innerHTML = '';
        const none = rows.length ? '' : emptyText();
        if (none) {
            const el = document.createElement('div');
            el.className = 'ntp-sug-none';
            el.textContent = none;
            box.appendChild(el);
        }
        if (!rows.length) {
            box.hidden = !none;
            input.setAttribute('aria-expanded', 'false');
            input.removeAttribute('aria-activedescendant');
            return;
        }
        rows.forEach((r, i) => {
            const el = document.createElement('div');
            el.className = 'ntp-sug';
            el.id = 'sug-' + i;
            el.setAttribute('role', 'option');
            const on = rowKey(r) === activeKey;
            el.classList.toggle('active', on);
            el.setAttribute('aria-selected', on ? 'true' : 'false');
            // a tab's second line says what Enter does, the others show their url
            const text = r.kind === 'session' || r.kind === 'search' ? { primary: r.title, secondary: '' } : window.Northstar.rowText(r.title, r.url);
            const main = document.createElement('span');
            main.className = 'ntp-sug-main';
            const title = document.createElement('span');
            title.className = 'ntp-sug-title';
            // bold the part you typed
            for (const seg of window.Northstar.emphasis(text.primary, input.value, 'match')) {
                const s = document.createElement('span');
                s.textContent = seg.text;
                if (seg.strong)
                    s.className = 'ntp-strong';
                title.appendChild(s);
            }
            main.appendChild(title);
            const secondary = r.kind === 'cmd' ? keyHint(r.accelerator)
                : r.kind === 'session' ? (r.count === 1 ? translate('ntp.sessionRowOne', 'Saved session · 1 tab')
                    : translate('ntp.sessionRow', 'Saved session · {n} tabs').replace('{n}', r.count))
                : r.kind === 'archived' ? translate('ntp.archivedRow', 'Archived · {ago}').replace('{ago}', util.timeAgo(r.at, Date.now(), document.documentElement.lang || 'en'))
                // every row is a tab here, so show the url instead of "Switch to tab"
                : r.kind === 'tab' ? (TABS || mode ? (text.secondary || KIND_LABEL.tab()) : KIND_LABEL.tab()) : text.secondary;
            if (secondary) {
                const sep = document.createElement('span');
                sep.className = 'ntp-sug-sep';
                sep.textContent = '—';
                const url = document.createElement('span');
                url.className = 'ntp-sug-url';
                url.textContent = secondary;
                main.append(sep, url);
            }
            if (r.url && r.kind !== 'search') el.title = r.url;
            el.append(rowIcon(r), main);
            el.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the field
            el.addEventListener('click', (e) => choose(r, e));
            el.addEventListener('auxclick', (e) => { if (e.button === 1) choose(r, e); });
            el.addEventListener('mousemove', () => { if (activeKey !== rowKey(r)) { activeKey = rowKey(r); render(); } });
            box.appendChild(el);
        });
        box.hidden = false;
        input.setAttribute('aria-expanded', 'true');
        const ai = activeIndex();
        if (ai >= 0) input.setAttribute('aria-activedescendant', 'sug-' + ai);
        else input.removeAttribute('aria-activedescendant');
    }
    function choose(r, ev) {
        if (r.kind === 'cmd' && r.id === 'saveSession') {
            saveSessionHere();
            return;
        }
        if (r.kind === 'cmd' || r.kind === 'archived' || r.kind === 'session') {
            if (!TABS) setMode(null, '');
            if (r.kind === 'cmd') window.tab?.runCommand?.(r.id);
            else window.tab?.shelfOpen?.(r.id);
            return;
        }
        if (TABS) {
            window.tab?.searchDone?.(r.index);
            return;
        }
        if (r.kind === 'tab' && !(ev && (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button === 1))) {
            window.tab?.switch?.(r.index);
            setMode(null, '');
            return;
        }
        open(r.url, ev);
    }
    // fills in the session's name and selects its row, so you can see what got saved
    async function saveSessionHere() {
        let saved = null;
        try { saved = await window.tab?.saveSession?.(); }
        catch (e) { log('save session: ' + e); }
        await loadShelf();
        if (!saved) {
            input.value = '';
            input.placeholder = translate('ntp.sessionNothing', 'No web pages to save in this space');
            rows = []; activeKey = null; render();
            return;
        }
        if (!TABS) setMode('tabs', saved.name);
        else { input.value = saved.name; update(); }
        activeKey = 'shelf:' + saved.id;
        render();
    }
    function clearField() {
        input.value = '';
        rows = [];
        activeKey = null;
        render();
    }
    const NEEDS_PAGE = new Set(['duplicateTab', 'togglePin', 'toggleReader', 'bookmarkPage', 'installApp', 'find',
        'print', 'savePage', 'viewSource', 'pictureInPicture', 'zoomIn', 'zoomOut', 'zoomReset', 'devTools']);
    const MAX_MODE_ROWS = 8;
    // rows(q) can return a promise, `empty` is shown when there's nothing at all
    const MODES = {
        tabs: {
            hint: () => translate('ntp.hintTabs', 'Search your tabs'),
            empty: () => translate('ntp.noTabs', 'No other tabs are open.'),
            load: () => Promise.all([loadOpenTabs(), loadShelf()]),
            rows: (q) => [...util.tabSearchRows(q, openTabs, MAX_MODE_ROWS), ...util.shelfRows(q, shelf, 4)],
        },
        bookmarks: {
            hint: () => translate('ntp.hintBookmarks', 'Search your bookmarks'),
            empty: () => translate('ntp.noBookmarks', 'Pages you bookmark show up here.'),
            load: loadBookmarks,
            rows: (q) => (q ? util.ntpSuggestions(q, { bookmarks }, MAX_MODE_ROWS)
                : bookmarks.slice(0, MAX_MODE_ROWS).map(b => ({ kind: 'bookmark', url: b.url, title: b.title }))),
        },
        history: { // shows nothing until you type
            hint: () => translate('ntp.hintHistory', 'Search pages you’ve visited'),
            empty: () => '',
            load: () => Promise.resolve(),
            rows: (q) => (q ? window.browserHistory.search(q, MAX_MODE_ROWS)
                .then(list => util.ntpSuggestions(q, { history: list || [] }, MAX_MODE_ROWS)) : []),
        },
        actions: {
            hint: () => translate('ntp.hintActions', 'Do something in Northstar'),
            empty: () => '',
            load: loadCommands,
            rows: (q) => {
                const usable = commands.filter(c => !NEEDS_PAGE.has(c.id));
                return q ? util.commandRows(q, usable, MAX_MODE_ROWS)
                    : usable.slice(0, MAX_MODE_ROWS).map(c => ({ kind: 'cmd', id: c.id, title: c.label, url: '', accelerator: c.accelerator || '' }));
            },
        },
    };
    let searched = false; // the current mode has answered, so an empty list really means empty
    function emptyText() {
        if (!mode || !searched)
            return '';
        const q = input.value.trim();
        return q ? translate('ntp.noMatch', 'Nothing matches “{q}”.').replace('{q}', q) : MODES[mode].empty();
    }
    const pills = [...document.querySelectorAll('.ntp-omni-pill')];
    // text: undefined keeps what's typed
    function setMode(next, text) {
        mode = next;
        searched = false;
        if (text != null) input.value = text;
        for (const p of pills) p.setAttribute('aria-pressed', p.dataset.mode === mode ? 'true' : 'false');
        input.placeholder = mode ? MODES[mode].hint() : translate('ntp.placeholder', 'Search or enter address');
        input.setAttribute('aria-label', input.placeholder);
        rows = [];
        activeKey = null;
        if (!mode) {
            update();
            return;
        }
        const on = mode;
        MODES[on].load().then(() => { if (mode === on) update(); });
    }
    function updateMode(mine) {
        const show = (list) => {
            if (mine !== seq) return; // a newer key press took over
            rows = list;
            searched = true;
            // there's no address to open here, so select the first row
            if (!rows.some(r => rowKey(r) === activeKey)) activeKey = rows[0] ? rowKey(rows[0]) : null;
            render();
        };
        const list = MODES[mode].rows(input.value.trim());
        if (Array.isArray(list)) show(list);
        else list.then(show).catch((e) => log('mode search: ' + e));
    }
    for (const p of pills) {
        p.hidden = PRIVATE && p.dataset.mode === 'history';
        p.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the field
        p.addEventListener('click', () => {
            input.focus();
            setMode(mode === p.dataset.mode ? null : p.dataset.mode);
        });
    }
    // tabs may have changed while this was in the background
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && mode) MODES[mode].load().then(() => { if (mode && document.activeElement === input) update(); });
    });

    // local rows show right away, history gets added once it arrives
    function update() {
        const q = input.value;
        const mine = ++seq;
        if (TABS) {
            // all tabs until you type, then matching tabs and commands
            rows = [...util.tabSearchRows(q, openTabs, 12), ...util.commandRows(q, commands, 5),
                ...util.shelfRows(q, shelf, 6)];
            if (!rows.some(r => rowKey(r) === activeKey)) activeKey = rows[0] ? rowKey(rows[0]) : null;
            render();
            return;
        }
        if (mode) {
            updateMode(mine);
            return;
        }
        const local = util.ntpSuggestions(q, { tabs: openTabs, bookmarks, history: [] }, 6);
        rows = local;
        if (!rows.some(r => rowKey(r) === activeKey)) activeKey = null;
        render();
        if (!q.trim() || PRIVATE || !window.browserHistory?.search)
            return;
        // same ranking as the address bar
        if (window.browserHistory.rank) {
            const tabsIn = openTabs.filter(t => t && /^https?:/i.test(t.url || '')).map(t => ({ index: t.index, url: t.url, title: t.title || '' }));
            Promise.all([
                window.browserHistory.rank(q.trim(), tabsIn, 6),
                window.browserHistory.searches(q.trim(), 3),
            ]).then(([ranked, searches]) => {
                if (mine !== seq || !Array.isArray(ranked)) return;
                rows = [...ranked.slice(0, MAX_MODE_ROWS - searches.length).map(r => r.type === 'switch-tab'
                    ? { kind: 'tab', url: r.url, title: r.title || '', index: r.tabIndex }
                    : { kind: r.type === 'bookmark' ? 'bookmark' : 'history', url: r.url, title: r.title || '' }),
                ...searches.map(s => ({ kind: 'search', title: s, url: util.exactSearchUrl(s, engines, defEngine) }))];
                if (!rows.some(r => rowKey(r) === activeKey)) activeKey = null;
                render();
            }).catch((e) => log('rank: ' + e));
            return;
        }
        window.browserHistory.search(q.trim(), 12).then((hist) => {
            if (mine !== seq) return; // a newer key press took over
            rows = util.ntpSuggestions(q, { tabs: openTabs, bookmarks, history: hist || [] }, 6);
            if (!rows.some(r => rowKey(r) === activeKey)) activeKey = null;
            render();
        }).catch((e) => log('history search: ' + e));
    }
    input.addEventListener('input', update);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (!rows.length) return;
            e.preventDefault();
            const i = activeIndex();
            const n = rows.length;
            if (TABS || mode) { // no "typed text" position, so it just wraps around
                const next = ((i < 0 ? 0 : i) + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
                activeKey = rowKey(rows[next]);
                render();
                return;
            }
            const next = e.key === 'ArrowDown' ? (i + 1) % (n + 1) : (i < 0 ? n - 1 : i - 1);
            activeKey = (next >= 0 && next < n) ? rowKey(rows[next]) : null; // n or -1 goes back to the typed text
            render();
        }
        else if (e.key === 'Delete' && e.shiftKey && rows[activeIndex()]?.kind === 'search') {
            e.preventDefault();
            window.browserHistory.forgetSearch(rows[activeIndex()].title).then(update)
                .catch((err) => log('forget search: ' + err));
        }
        else if (e.key === 'Delete' && e.shiftKey && (TABS || mode === 'tabs')) {
            const sel = rows[activeIndex()];
            if (!sel || (sel.kind !== 'archived' && sel.kind !== 'session')) return;
            e.preventDefault();
            window.tab?.shelfRemove?.(sel.id).then(loadShelf).then(update)
                .catch((err) => log('shelf remove: ' + err));
        }
        else if (e.key === 'Escape') {
            if (TABS) { // back to the tab you came from
                e.preventDefault();
                window.tab?.searchDone?.(null);
                return;
            }
            if (input.value || (rows.length && !mode)) {
                e.preventDefault();
                clearField();
                if (mode) update();
            }
            else if (mode) {
                e.preventDefault();
                setMode(null);
            }
        }
        else if (e.key === 'Backspace' && mode && !input.value && !e.repeat) {
            e.preventDefault();
            setMode(null);
        }
    });
    // a click anywhere in the box focuses the field
    form.addEventListener('mousedown', (e) => {
        if (e.target.closest('button, input')) return;
        e.preventDefault();
        input.focus();
    });
    form.addEventListener('submit', (e) => {
        e.preventDefault();
        const sel = rows[activeIndex()];
        if (sel) {
            choose(sel, null);
            return;
        }
        if (TABS || mode)
            return; // these never open what was typed
        const v = input.value.trim();
        if (v) open(util.toNavigableUrl(v, engines, defEngine), null);
    });
    if (!TABS) // in tab search the list always stays
        input.addEventListener('blur', () => { setTimeout(() => { if (document.activeElement !== input) { rows = []; searched = false; render(); } }, 0); });
    input.addEventListener('focus', () => { if (TABS || mode || input.value.trim()) update(); });
    if (TABS) {
        document.body.classList.add('ntp-tabsearch');
        document.getElementById('customise').hidden = true;
        input.placeholder = translate('ntp.searchTabsCommands', 'Search tabs and commands');
        input.setAttribute('aria-label', input.placeholder);
        document.title = translate('ntp.searchTabs', 'Search open tabs');
        Promise.all([loadCommands(), loadShelf()]).then(() => { if (input.value.trim()) update(); });
    }

    const NTP_DEFAULTS = { shortcuts: true, tiles: [], hidden: [] };
    function readCfg() {
        let v = {};
        try { v = (window.northstarSettings?.getSync() || {}).newTabPage || {}; }
        catch (e) { log('settings: ' + e); }
        return {
            ...NTP_DEFAULTS, ...v,
            tiles: Array.isArray(v.tiles) ? v.tiles.filter(t => t && t.url) : [],
            hidden: Array.isArray(v.hidden) ? v.hidden.filter(Boolean) : [],
        };
    }
    let config = readCfg();
    function saveCfg(next) {
        config = next;
        try { window.northstarSettings?.set?.('newTabPage', config); }
        catch (e) { log('save settings: ' + e); }
        applySections();
        renderTiles();
        syncPanel();
    }

    const grid = document.getElementById('links-grid');
    const linksSection = document.getElementById('links');
    const MAX_TILES = 10;
    let lastFrequent = [];
    let lastEssentials = [];
    function iconButton(cls, label, glyph, onClick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ntp-tile-act ' + cls;
        b.title = label;
        b.setAttribute('aria-label', label);
        b.textContent = glyph;
        b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
        return b;
    }
    function tile(t) {
        const wrap = document.createElement('div');
        wrap.className = 'ntp-tile-wrap';
        const b = document.createElement('button');
        b.className = 'ntp-tile';
        b.title = t.url;
        const label = document.createElement('span');
        label.className = 'ntp-tile-label';
        label.textContent = t.title || hostOf(t.url) || t.url;
        b.append(favicon(t.url), label);
        makeOpenable(b, t.url);
        wrap.appendChild(b);
        if (t.source === 'custom') {
            wrap.appendChild(iconButton('is-edit', translate('ntp.editShortcut', 'Edit shortcut'), '\u270E', () => openTileDialog(t)));
            wrap.appendChild(iconButton('is-remove', translate('ntp.remove', 'Remove'), '\u00D7', () =>
                saveCfg({ ...config, tiles: config.tiles.filter(x => x.url !== t.url) })));
        }
        else {
            // it's not your own tile, so hide it instead of deleting
            wrap.appendChild(iconButton('is-remove', translate('ntp.hide', 'Don\u2019t show'), '\u00D7', () =>
                saveCfg({ ...config, hidden: [...config.hidden.filter(u => u !== t.url), t.url].slice(-200) })));
        }
        return wrap;
    }
    function addTile() {
        const b = document.createElement('button');
        b.className = 'ntp-tile ntp-tile-add';
        const plus = document.createElement('span');
        plus.className = 'ntp-fav ntp-fav-add';
        plus.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.9L12 20.1M3.9 12L20.1 12"/></svg>';
        const label = document.createElement('span');
        label.className = 'ntp-tile-label';
        label.textContent = translate('ntp.addShortcut', 'Add shortcut');
        b.append(plus, label);
        b.addEventListener('click', () => openTileDialog(null));
        return b;
    }
    function renderTiles() {
        const items = util.ntpTiles(config, {
            essentials: lastEssentials,
            frequent: lastFrequent,
        }, MAX_TILES);
        grid.innerHTML = '';
        for (const it of items) grid.appendChild(tile(it));
        if (config.tiles.length < MAX_TILES) grid.appendChild(addTile());
        linksSection.hidden = !config.shortcuts;
    }
    async function loadLinks(frequent) {
        lastFrequent = frequent || [];
        try { lastEssentials = ((await window.essentials?.list?.()) || []).filter(e => e && e.url); }
        catch (e) { log('essentials: ' + e); lastEssentials = []; }
        renderTiles();
    }

    const dlg = document.getElementById('tile-dialog');
    const dlgForm = document.getElementById('tile-form');
    const dlgName = document.getElementById('tile-name');
    const dlgUrl = document.getElementById('tile-url');
    const dlgErr = document.getElementById('tile-err');
    const dlgTitle = document.getElementById('tile-title');
    let editing = null; // null = adding a new one
    function openTileDialog(t) {
        editing = t;
        dlgTitle.textContent = t ? translate('ntp.editShortcut', 'Edit shortcut') : translate('ntp.addShortcut', 'Add shortcut');
        dlgName.value = t ? (t.title || '') : '';
        dlgUrl.value = t ? t.url : '';
        dlgErr.hidden = true;
        try { dlg.showModal(); }
        catch (e) { log('dialog: ' + e); return; }
        (t ? dlgName : dlgUrl).focus();
    }
    document.getElementById('tile-cancel').addEventListener('click', () => dlg.close());
    dlgForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const url = util.tileUrl(dlgUrl.value);
        if (!url) {
            dlgErr.hidden = false;
            dlgUrl.focus();
            return;
        }
        const tileObj = { url, title: dlgName.value.trim() || hostOf(url) };
        const others = config.tiles.filter(x => x.url !== url && (!editing || x.url !== editing.url));
        let tiles;
        if (editing) {
            // keeps its position
            const at = config.tiles.findIndex(x => x.url === editing.url);
            tiles = [...others];
            tiles.splice(at < 0 ? tiles.length : Math.min(at, tiles.length), 0, tileObj);
        }
        else {
            tiles = [...others, tileObj];
        }
        dlg.close();
        saveCfg({ ...config, tiles: tiles.slice(0, MAX_TILES), hidden: config.hidden.filter(u => u !== url) });
    });

    const custBtn = document.getElementById('customise');
    const panel = document.getElementById('custom-panel');
    const optShortcuts = document.getElementById('opt-shortcuts');
    const restoreBtn = document.getElementById('opt-restore');
    function syncPanel() {
        optShortcuts.checked = !!config.shortcuts;
        restoreBtn.hidden = config.hidden.length === 0;
    }
    function setPanel(open) {
        panel.hidden = !open;
        custBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) syncPanel();
    }
    custBtn.addEventListener('click', (e) => { e.stopPropagation(); setPanel(panel.hidden); });
    panel.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => { if (!panel.hidden) setPanel(false); });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !panel.hidden) { setPanel(false); custBtn.focus(); }
    });
    optShortcuts.addEventListener('change', () => saveCfg({ ...config, shortcuts: optShortcuts.checked }));
    restoreBtn.addEventListener('click', () => saveCfg({ ...config, hidden: [] }));
    function applySections() {
        linksSection.hidden = !config.shortcuts;
        document.body.classList.toggle('ntp-minimal', !config.shortcuts);
    }

    async function loadAll() {
        if (TABS) {
            await loadOpenTabs();
            update();
            return;
        }
        config = readCfg(); // another new-tab page may have changed it
        let frequent = [];
        if (!PRIVATE) {
            try {
                frequent = await window.browserHistory?.topSites?.(MAX_TILES * 2);
            }
            catch (e) { log('history: ' + e); }
        }
        await Promise.all([loadBookmarks(), loadOpenTabs()]);
        await loadLinks(frequent || []);
        applySections();
    }
    loadAll();
    // may be out of date if the tab was in the background
    document.addEventListener('visibilitychange', () => { if (!document.hidden) loadAll(); });
    window.addEventListener('focus', () => { loadOpenTabs(); });
    try { window.browserBookmarks?.onChanged?.(() => loadAll()); } catch (e) { log('bookmarks onChanged: ' + e); }
    try { window.essentials?.onChanged?.(() => loadAll()); } catch (e) { log('essentials onChanged: ' + e); }
    setTimeout(() => { try { input.focus(); } catch (e) { log('focus: ' + e); } }, 0);
})();
