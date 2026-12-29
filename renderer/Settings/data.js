// how long history is kept, restored tabs and windows, site zoom, the log
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initDataSettings = function initDataSettings({ settings, save, showToast }) {
        const historyDays = document.getElementById('history-days');
        if (historyDays) {
            historyDays.value = String(settings.historyDays ?? 90);
            historyDays.addEventListener('change', async () => {
                await save('historyDays', parseInt(historyDays.value, 10) || 0);
                showToast('History retention updated');
            });
        }
        const restoreHistoryToggle = document.getElementById('restore-tab-history');
        if (restoreHistoryToggle) {
            restoreHistoryToggle.checked = settings.restoreTabHistory !== false;
            restoreHistoryToggle.addEventListener('change', () => save('restoreTabHistory', restoreHistoryToggle.checked));
        }
        const restoreWindowsToggle = document.getElementById('restore-all-windows');
        if (restoreWindowsToggle) {
            restoreWindowsToggle.checked = settings.restoreAllWindows !== false;
            restoreWindowsToggle.addEventListener('change', () => save('restoreAllWindows', restoreWindowsToggle.checked));
        }
        const zoomList = document.getElementById('zoom-list');
        async function renderZoom() {
            if (!zoomList)
                return;
            const rows = await window.northstarZoom.list();
            zoomList.textContent = '';
            if (!rows.length) {
                const empty = document.createElement('div');
                empty.className = 'empty-note';
                empty.textContent = 'No sites zoomed yet.';
                zoomList.appendChild(empty);
                return;
            }
            for (const r of rows) {
                const row = document.createElement('div');
                row.className = 'zoom-row';
                const origin = document.createElement('span');
                origin.className = 'origin';
                origin.textContent = r.origin;
                const pct = document.createElement('span');
                pct.className = 'pct';
                pct.textContent = r.percent + '%';
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'del';
                deleteBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
                deleteBtn.title = `Reset zoom for ${r.origin}`;
                deleteBtn.addEventListener('click', async () => {
                    await window.northstarZoom.clear(r.origin);
                    renderZoom();
                });
                row.append(origin, pct, deleteBtn);
                zoomList.appendChild(row);
            }
        }
        document.getElementById('clear-zoom')?.addEventListener('click', async () => {
            await window.northstarZoom.clear(null);
            showToast('Site zoom reset');
            renderZoom();
        });
        document.getElementById('clear-cert')?.addEventListener('click', async () => {
            await window.userData.clearCertExceptions();
            showToast('Certificate exceptions forgotten');
        });
        document.getElementById('open-log')?.addEventListener('click', () => window.userData.openLog());
        renderZoom();
    };
})(window);
