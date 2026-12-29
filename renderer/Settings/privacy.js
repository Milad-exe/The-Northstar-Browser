// privacy switches, the blocked counter and clearing browsing data
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initPrivacySettings = function initPrivacySettings({ settings, save, showToast }) {
        const privacyToggles = [
            { id: 'adblock-toggle', key: 'adBlockEnabled', label: 'Ad & tracker blocking' },
            { id: 'thirdparty-toggle', key: 'blockThirdPartyCookies', label: 'Third-party cookie blocking' },
            { id: 'https-toggle', key: 'httpsUpgrade', label: 'HTTPS upgrade' },
            { id: 'params-toggle', key: 'stripTrackingParams', label: 'Tracking-parameter stripping' },
            { id: 'suggest-toggle', key: 'searchSuggestions', label: 'Search suggestions' },
            { id: 'signals-toggle', key: 'privacySignals', label: 'Do Not Track / GPC signals' },
            { id: 'referrer-toggle', key: 'trimReferrer', label: 'Referrer minimization' },
        ];
        privacyToggles.forEach(({ id, key, label }) => {
            const el = document.getElementById(id);
            if (!el)
                return;
            el.checked = settings[key] !== false; // on by default
            el.addEventListener('change', async () => {
                await save(key, el.checked);
                showToast(`${label} ${el.checked ? 'on' : 'off'}`);
            });
        });
        const privacyCount = document.getElementById('privacy-count');
        async function refreshPrivacyStats() {
            try {
                const s = await window.northstarSettings.privacyStats();
                if (privacyCount && s && typeof s.blocked === 'number') {
                    privacyCount.textContent = s.blocked.toLocaleString();
                }
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshPrivacyStats: ' + e); }
        }
        refreshPrivacyStats();
        setInterval(refreshPrivacyStats, 2000);
        document.getElementById('btn-clear-data')?.addEventListener('click', async () => {
            const types = {
                history: document.getElementById('cbd-history').checked,
                cookies: document.getElementById('cbd-cookies').checked,
                cache: document.getElementById('cbd-cache').checked,
                downloads: document.getElementById('cbd-downloads').checked,
            };
            if (!Object.values(types).some(Boolean)) {
                showToast('Nothing selected');
                return;
            }
            const range = document.getElementById('cbd-range').value;
            const rangeLabel = document.querySelector('#cbd-range option:checked')?.textContent || '';
            if (!confirm(`Clear the selected data (${rangeLabel})? This cannot be undone.`))
                return;
            try {
                const res = await window.northstarSettings.clearBrowsingData({ range, types });
                showToast(res?.ok ? 'Browsing data cleared' : 'Failed to clear data');
            }
            catch {
                showToast('Failed to clear data');
            }
        });
    };
})(window);
