// Tidy only shows up when there's something to do, the rules are in features/tabs/tidy.js
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTidy = function createTidy(ctx) {
        const { openCtxMenu, showNotice, setStripOrder } = ctx;
        const UNDO_MS = 12_000;
        const translate = (key, fallback, n) => {
            const v = root.Northstar.i18n?.t(key);
            return (!v || v === key ? fallback : v).replace('{n}', n);
        };
        const plural = (key, n, one, many) => (n === 1 ? translate(`${key}.one`, one, n) : translate(`${key}.many`, many, n));
        // kind -> [icon, menu label, text shown afterwards]
        const KINDS = {
            duplicates: ['duplicate',
                (n) => plural('tidy.duplicates', n, 'Close 1 duplicate', 'Close {n} duplicates'),
                (n) => plural('tidy.duplicatesDone', n, 'Closed 1 duplicate.', 'Closed {n} duplicates.')],
            idle: ['save',
                (n) => plural('tidy.idle', n, 'Put away 1 tab unused for a day', 'Put away {n} tabs unused for a day'),
                (n) => plural('tidy.idleDone', n, 'Put away 1 tab. Search tabs to find it again.', 'Put away {n} tabs. Search tabs to find them again.')],
            sites: ['folder',
                (n) => plural('tidy.sites', n, 'Group 1 tab by site', 'Group {n} tabs by site'),
                (n) => plural('tidy.sitesDone', n, 'Grouped 1 tab by site.', 'Grouped {n} tabs by site.')],
        };
        async function run(kind) {
            const n = await root.tidy.run(kind);
            if (!n)
                return;
            showNotice({
                text: KINDS[kind][2](n),
                action: translate('tidy.undo', 'Undo'),
                forMs: UNDO_MS,
                onAction: async () => {
                    const order = await root.tidy.undo();
                    if (order) setStripOrder(order);
                },
            });
        }
        // [] if there's nothing to do
        const rowsFor = (s) => Object.keys(KINDS).filter(k => s?.[k])
            .map(k => [KINDS[k][1](s[k]), () => run(k), '', { glyph: KINDS[k][0] }]);
        const rows = async () => rowsFor(await root.tidy.summary());

        function init() {
            const count = document.getElementById('tabs-count');
            const btn = document.getElementById('tidy-btn');
            if (!count || !btn || !root.tidy)
                return;
            const paint = async () => {
                const s = await root.tidy.summary();
                if (!s)
                    return;
                count.textContent = plural('tidy.count', s.count, '1 tab', '{n} tabs');
                count.hidden = !s.count;
                btn.hidden = !rowsFor(s).length;
            };
            let timer = null;
            const runSoon = () => {
                clearTimeout(timer);
                timer = setTimeout(() => paint().catch(e => root.northstarLog?.debug('renderer', 'tidy: ' + e)), 150);
            };
            for (const on of ['onTabCreated', 'onTabRemoved', 'onTabSwitched', 'onUrlUpdated'])
                root.tab[on]?.(runSoon);
            ctx.onFolders(runSoon);
            root.addEventListener('focus', runSoon); // a tab going idle sends no event, so check on focus
            btn.addEventListener('click', async () => {
                const r = btn.getBoundingClientRect();
                const list = await rows();
                if (list.length) openCtxMenu(r.left, r.bottom + 4, list);
                else runSoon();
            });
            runSoon();
        }
        return { init, rows };
    };
})(typeof window !== 'undefined' ? window : globalThis);
