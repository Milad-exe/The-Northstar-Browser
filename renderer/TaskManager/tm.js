'use strict';
// Task manager page: polls the process list every two seconds, keeps the
// selection by process (not row position) as rows re-sort, and ends the
// selected tab's process on "End process" (or Delete).
(() => {
    const translate = (k, f) => {
        try { const v = window.Northstar?.i18n?.t(k); return (v && v !== k) ? v : f; }
        catch { return f; }
    };
    try {
        window.Northstar.i18n.init(window.northstarI18n?.getSync() || {});
        window.Northstar.i18n.apply(document);
    }
    catch { /* labels fall back to the English in the markup */ }

    const body = document.getElementById('rows');
    const endBtn = document.getElementById('end');
    const total = document.getElementById('tm-total');
    let rows = [];
    let selected = null; // a pid

    const KIND = {
        browser: () => translate('tm.kind.browser', 'Browser'),
        gpu: () => translate('tm.kind.gpu', 'GPU'),
        app: () => translate('tm.kind.app', 'Interface'),
        utility: () => translate('tm.kind.utility', 'Utility'),
        tab: (r) => (r.tabs > 1 ? translate('tm.kind.tabs', '{n} tabs').replace('{n}', r.tabs) : translate('tm.kind.tab', 'Tab')),
        slept: () => translate('tm.kind.slept', 'Asleep'),
        other: () => '',
    };
    const formatMb = (n) => `${n.toLocaleString()} MB`;

    function render() {
        body.textContent = '';
        for (const r of rows) {
            const tr = document.createElement('tr');
            tr.setAttribute('aria-selected', r.pid != null && r.pid === selected ? 'true' : 'false');
            if (r.kind === 'slept') tr.className = 'slept';
            const name = document.createElement('td');
            name.className = 'tm-name';
            name.textContent = r.kind === 'browser' ? translate('tm.browser', 'Browser')
                : r.kind === 'gpu' ? translate('tm.gpu', 'GPU process')
                : r.kind === 'app' ? translate('tm.app', 'Browser interface')
                : r.title;
            const kind = (KIND[r.kind] || KIND.other)(r);
            if (kind && r.kind !== 'browser' && r.kind !== 'gpu' && r.kind !== 'app') {
                const k = document.createElement('span');
                k.className = 'tm-kind';
                k.textContent = kind;
                name.appendChild(k);
            }
            const mem = document.createElement('td');
            mem.className = 'tm-num';
            mem.textContent = r.kind === 'slept' ? '—' : formatMb(r.mem);
            const cpu = document.createElement('td');
            cpu.className = 'tm-num';
            cpu.textContent = r.kind === 'slept' ? '—' : `${r.cpu.toFixed(1)}%`;
            tr.append(name, mem, cpu);
            tr.addEventListener('click', () => { selected = r.pid; render(); });
            body.appendChild(tr);
        }
        const sel = rows.find(r => r.pid != null && r.pid === selected);
        endBtn.disabled = !(sel && sel.canEnd);
        const sum = rows.reduce((a, r) => a + r.mem, 0);
        total.textContent = translate('tm.total', 'Total memory: {mb}').replace('{mb}', formatMb(sum));
    }

    async function refresh() {
        try { rows = (await window.taskManager.snapshot()) || []; }
        catch { rows = []; }
        if (selected != null && !rows.some(r => r.pid === selected)) selected = null;
        render();
    }
    async function endSelected() {
        const sel = rows.find(r => r.pid === selected);
        if (!sel || !sel.canEnd) return;
        try { await window.taskManager.end(sel.pid); }
        catch { /* the next refresh shows the truth */ }
        selected = null;
        refresh();
    }
    endBtn.addEventListener('click', endSelected);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Delete') { e.preventDefault(); endSelected(); return; }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const live = rows.filter(r => r.pid != null);
        if (!live.length) return;
        const i = live.findIndex(r => r.pid === selected);
        const n = e.key === 'ArrowDown' ? Math.min(live.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
        selected = live[n].pid;
        render();
    });
    refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, 2000);
})();
