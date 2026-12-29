// version info and updates
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initAboutSettings = function initAboutSettings({ settings, save, showToast }) {
        if (settings._version) {
            document.getElementById('about-version').textContent = 'Version ' + settings._version;
        }
        (async () => {
            const grid = document.getElementById('version-grid');
            if (!grid)
                return;
            try {
                const v = await window.userData.versions();
                const versionEl = document.getElementById('about-version');
                if (versionEl && (v.commit || v.mode)) {
                    const bits = ['Version ' + (v.app || settings._version || '')];
                    if (v.commit && v.commit !== 'unknown') bits.push(v.commit);
                    if (v.mode) bits.push(v.mode);
                    versionEl.textContent = bits.join(' · ');
                }
                // a dev build has no build date
                const OS_NAMES = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
                const LABELS = {
                    app: ['Version'], commit: ['Commit'],
                    builtAt: ['Built', (x) => (x && x !== 'dev' ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(x)) : null)],
                    mode: ['Build', (x) => (x === 'dev' ? 'Development' : x ? x[0].toUpperCase() + x.slice(1) : null)],
                    electron: ['Electron'], chrome: ['Engine'], node: ['Node.js'],
                    platform: ['Platform', (x) => { const [os, arch] = String(x).split(' '); return (OS_NAMES[os] || os) + (arch ? ' (' + arch + ')' : ''); }],
                };
                for (const [k, val] of Object.entries(v)) {
                    const [label, fmt] = LABELS[k] || [k];
                    let shown = val;
                    try { shown = fmt ? fmt(val) : val; }
                    catch (e) { window.northstarLog?.debug('settings', 'version label: ' + e); }
                    if (shown == null || shown === '' || shown === 'unknown')
                        continue;
                    const key = document.createElement('span');
                    key.className = 'k';
                    key.textContent = label;
                    const value = document.createElement('span');
                    value.className = 'v';
                    value.textContent = shown;
                    grid.append(key, value);
                }
            }
            catch (e) { window.northstarLog?.debug('settings', 'renderZoom: ' + e); }
        })();

        const updateState = document.getElementById('update-state');
        const updateDetail = document.getElementById('update-detail');
        const checkBtn = document.getElementById('check-update');
        const installBtn = document.getElementById('install-update');
        const releaseBtn = document.getElementById('open-release');
        const progress = document.getElementById('update-progress');
        const progressBar = document.getElementById('update-progress-bar');
        const autoToggle = document.getElementById('auto-update');
        let releaseUrl = '';
        const DEFAULT_DETAIL = updateDetail?.textContent || '';
        function renderUpdate(s) {
            if (!s || !updateState) return;
            const show = (el, on) => el?.classList.toggle('hidden', !on);
            releaseUrl = s.url || '';
            show(installBtn, s.status === 'ready');
            show(releaseBtn, s.status === 'available' && !!releaseUrl);
            show(checkBtn, s.status !== 'ready');
            checkBtn.disabled = s.status === 'checking' || s.status === 'downloading';
            show(progress, s.status === 'downloading');
            if (progressBar) progressBar.style.transform = `scaleX(${(s.percent || 0) / 100})`;
            updateDetail.textContent = DEFAULT_DETAIL;
            switch (s.status) {
                case 'checking': updateState.textContent = 'Checking for updates…'; break;
                case 'current': updateState.textContent = `Northstar ${s.current} is up to date.`; break;
                case 'downloading': updateState.textContent = `Downloading Northstar ${s.latest}… ${s.percent || 0}%`; break;
                case 'ready':
                    updateState.textContent = `Northstar ${s.latest} is ready to install.`;
                    updateDetail.textContent = 'Relaunch now, or it installs the next time you quit. Your tabs come back.';
                    break;
                case 'available':
                    updateState.textContent = `Version ${s.latest} is available. You have ${s.current}.`;
                    updateDetail.textContent = 'This build cannot update itself. Download the new version from the release page.';
                    break;
                case 'error': updateState.textContent = s.error || 'Could not check for updates.'; break;
                default: updateState.textContent = `Version ${s.current}.`;
            }
            if (autoToggle) autoToggle.checked = s.auto !== false;
        }
        checkBtn?.addEventListener('click', async () => renderUpdate(await window.userData.checkUpdate(true)));
        installBtn?.addEventListener('click', () => window.userData.installUpdate());
        releaseBtn?.addEventListener('click', () => { if (releaseUrl) window.userData.openRelease(releaseUrl); });
        document.getElementById('open-privacy')?.addEventListener('click', () =>
            window.userData.openRelease('https://github.com/Milad-exe/The-Northstar-Browser/blob/main/PRIVACY.md'));
        document.getElementById('open-notices')?.addEventListener('click', () => window.userData.openNotices());
        autoToggle?.addEventListener('change', async () => {
            await save('autoUpdate', autoToggle.checked);
            showToast(autoToggle.checked ? 'Northstar will update automatically' : 'Automatic updates are off');
        });
        window.userData.onUpdateState?.(renderUpdate);
        window.userData.updateState?.().then(renderUpdate).catch((e) => window.northstarLog?.debug('settings', 'update state: ' + e));
    };
})(window);
