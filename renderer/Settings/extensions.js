// installed extensions and adding new ones
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initExtensionSettings = function initExtensionSettings({ showToast }) {
        const extList = document.getElementById('ext-list');
        const extEmpty = document.getElementById('ext-empty');
        const extError = document.getElementById('ext-error');
        function extShowError(msg) {
            extError.textContent = msg || '';
            extError.classList.toggle('show', !!msg);
        }
        const extCount = document.getElementById('ext-count');
        async function refreshExtensions() {
            let items = [];
            try {
                items = await window.northstarExtensions.list();
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshExtensions: ' + e); }
            extList.innerHTML = '';
            extEmpty.style.display = items.length ? 'none' : 'block';
            if (extCount)
                extCount.textContent = items.length ? `(${items.length})` : '';
            for (const ext of items) {
                const row = document.createElement('div');
                row.className = 'ext-row' + (ext.enabled ? '' : ' disabled');
                const icon = document.createElement('div');
                icon.className = 'ext-icon';
                if (ext.icon) {
                    const img = document.createElement('img');
                    img.alt = '';
                    img.src = ext.icon;
                    img.onerror = () => { icon.textContent = (ext.name || '?').charAt(0).toUpperCase(); };
                    icon.appendChild(img);
                }
                else {
                    icon.textContent = (ext.name || '?').charAt(0).toUpperCase();
                }
                const info = document.createElement('div');
                info.className = 'ext-info';
                const name = document.createElement('div');
                name.className = 'ext-name';
                name.textContent = ext.name;
                const meta = document.createElement('div');
                meta.className = 'ext-meta';
                meta.textContent = (ext.version ? 'v' + ext.version : '') + (ext.enabled ? '' : ' · disabled');
                info.appendChild(name);
                if (ext.description) {
                    const desc = document.createElement('div');
                    desc.className = 'ext-desc';
                    desc.textContent = ext.description;
                    info.appendChild(desc);
                }
                info.appendChild(meta);
                const controls = document.createElement('div');
                controls.className = 'ext-controls';
                if (ext.optionsUrl) {
                    const optBtn = document.createElement('button');
                    optBtn.className = 'btn btn-sm';
                    optBtn.textContent = 'Options';
                    optBtn.disabled = !ext.enabled;
                    optBtn.addEventListener('click', () => window.northstarExtensions.openOptions(ext.id));
                    controls.appendChild(optBtn);
                }
                const toggle = document.createElement('label');
                toggle.className = 'toggle';
                toggle.title = ext.enabled ? 'Disable' : 'Enable';
                toggle.innerHTML = `<input type="checkbox" ${ext.enabled ? 'checked' : ''}><span class="switch-track"></span>`;
                toggle.querySelector('input').addEventListener('change', async (e) => {
                    await window.northstarExtensions.setEnabled(ext.id, e.target.checked);
                    refreshExtensions();
                });
                controls.appendChild(toggle);
                const removeBtn = document.createElement('button');
                removeBtn.className = 'btn btn-danger btn-sm';
                removeBtn.textContent = 'Remove';
                removeBtn.addEventListener('click', async () => {
                    if (!confirm(`Remove "${ext.name}"?`))
                        return;
                    removeBtn.disabled = true;
                    try {
                        await window.northstarExtensions.remove(ext.id);
                        showToast(`Removed "${ext.name}"`);
                    }
                    catch (err) {
                        extShowError(`Could not remove "${ext.name}": ${err.message || err}`);
                    }
                    refreshExtensions();
                });
                controls.appendChild(removeBtn);
                row.appendChild(icon);
                row.appendChild(info);
                row.appendChild(controls);
                extList.appendChild(row);
            }
        }
        // so a slow install can't be started twice
        const extInstallBtns = ['btn-ext-store', 'btn-ext-unpacked', 'btn-ext-crx', 'btn-ext-install-id']
            .map(id => document.getElementById(id)).filter(Boolean);
        function setExtBusy(busy) { extInstallBtns.forEach(b => { b.disabled = busy; }); }
        async function addExtension(mode) {
            extShowError('');
            setExtBusy(true);
            try {
                const res = await window.northstarExtensions.add(mode);
                if (res?.canceled)
                    return;
                if (res?.ok)
                    showToast(`Added "${res.name}"`);
                else
                    extShowError(res?.error || 'Failed to add extension');
            }
            catch (err) {
                extShowError(err.message || 'Failed to add extension');
            }
            finally {
                setExtBusy(false);
            }
        }
        document.getElementById('btn-ext-store')?.addEventListener('click', () => window.northstarExtensions.openStore());
        document.getElementById('btn-ext-unpacked')?.addEventListener('click', () => addExtension('unpacked'));
        document.getElementById('btn-ext-crx')?.addEventListener('click', () => addExtension('crx'));
        const idInput = document.getElementById('ext-id-input');
        const installIdBtn = document.getElementById('btn-ext-install-id');
        installIdBtn?.addEventListener('click', async () => {
            const val = (idInput.value || '').trim();
            if (!val)
                return;
            extShowError('');
            setExtBusy(true);
            const label = installIdBtn.textContent;
            installIdBtn.textContent = 'Installing…';
            try {
                const res = await window.northstarExtensions.installId(val);
                if (res?.ok) {
                    showToast(`Installed "${res.name}"`);
                    idInput.value = '';
                }
                else
                    extShowError(res?.error || 'Install failed');
            }
            catch (err) {
                extShowError(err.message || 'Install failed');
            }
            finally {
                setExtBusy(false);
                installIdBtn.textContent = label;
            }
        });
        idInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter')
            installIdBtn.click(); });
        window.northstarExtensions?.onChanged(() => refreshExtensions());
        // may be out of date if the tab was in the background
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible')
                refreshExtensions();
        });
        refreshExtensions();
    };
})(window);
