// the list of search engines, adding and removing them
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initSearchEngineSettings = function initSearchEngineSettings({ settings, save, showToast }) {
        const searchEngineSelect = document.getElementById('search-engine');
        const engineList = document.getElementById('engine-list');
        const engineName = document.getElementById('engine-name');
        const engineKeyword = document.getElementById('engine-keyword');
        const engineUrl = document.getElementById('engine-url');
        const engineSave = document.getElementById('engine-save');
        async function renderEngines() {
            const engines = await window.northstarEngines.list();
            const current = settings.searchEngine || 'google';
            searchEngineSelect.textContent = '';
            for (const e of engines) {
                const opt = document.createElement('option');
                opt.value = e.id;
                opt.textContent = e.name;
                searchEngineSelect.appendChild(opt);
            }
            searchEngineSelect.value = engines.some(e => e.id === current) ? current : 'google';
            engineList.textContent = '';
            for (const e of engines) {
                const row = document.createElement('div');
                row.className = 'engine-row';
                const name = document.createElement('span');
                name.className = 'name';
                name.textContent = e.name;
                row.appendChild(name);
                if (e.keyword) {
                    const kw = document.createElement('span');
                    kw.className = 'kw';
                    kw.textContent = e.keyword;
                    row.appendChild(kw);
                }
                const host = document.createElement('span');
                host.className = 'host';
                try { host.textContent = new URL(e.url.replace('%s', 'q')).hostname; }
                catch { host.textContent = ''; }
                row.appendChild(host);
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'del';
                deleteBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
                deleteBtn.title = e.builtIn ? 'Built-in engines cannot be removed' : `Remove ${e.name}`;
                deleteBtn.setAttribute('aria-label', deleteBtn.title);
                deleteBtn.disabled = !!e.builtIn;
                deleteBtn.addEventListener('click', async () => {
                    await window.northstarEngines.remove(e.id);
                    if (searchEngineSelect.value === e.id)
                        await save('searchEngine', 'google');
                    showToast(`Removed ${e.name}`);
                    renderEngines();
                });
                row.appendChild(deleteBtn);
                engineList.appendChild(row);
            }
        }
        searchEngineSelect.addEventListener('change', async () => {
            settings.searchEngine = searchEngineSelect.value;
            await save('searchEngine', searchEngineSelect.value);
            showToast('Search engine updated');
        });
        engineSave?.addEventListener('click', async () => {
            const res = await window.northstarEngines.save({
                name: engineName.value.trim(),
                keyword: engineKeyword.value.trim(),
                url: engineUrl.value.trim(),
            });
            if (!res?.ok) {
                showToast(res?.error || 'Could not add that engine');
                return;
            }
            engineName.value = engineKeyword.value = engineUrl.value = '';
            showToast('Search engine added');
            renderEngines();
        });
        renderEngines();
    };
})(window);
