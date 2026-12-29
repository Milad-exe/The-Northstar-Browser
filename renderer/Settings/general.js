// startup, default browser, tab sleep and the other switches under General
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initGeneralSettings = function initGeneralSettings({ settings, save, showToast }) {
        const startupRadios = document.querySelectorAll('input[name="startup"]');
        const startupVal = settings.persistAllTabs ? 'restore' : 'new-tab';
        startupRadios.forEach(r => { if (r.value === startupVal)
            r.checked = true; });
        startupRadios.forEach(r => {
            r.addEventListener('change', async () => {
                await save('persistAllTabs', r.value === 'restore');
            });
        });

        const defaultState = document.getElementById('default-browser-state');
        const makeDefaultBtn = document.getElementById('make-default');
        async function refreshDefaultBrowser() {
            try {
                const state = await window.userData.defaultBrowserStatus();
                if (state.isDefault) {
                    defaultState.textContent = 'Northstar is your default browser.';
                    makeDefaultBtn.classList.add('hidden');
                }
                else {
                    defaultState.textContent = 'Links from other apps open in a different browser.';
                    makeDefaultBtn.classList.remove('hidden');
                }
            }
            catch {
                defaultState.textContent = 'Could not read the current default.';
            }
        }
        makeDefaultBtn?.addEventListener('click', async () => {
            const res = await window.userData.makeDefaultBrowser();
            if (res?.openedSettings)
                showToast('Choose Northstar in the Default Apps pane');
            else
                showToast(res?.isDefault ? 'Northstar is now the default browser' : 'The system did not accept the change');
            refreshDefaultBrowser();
        });
        refreshDefaultBrowser();

        const tabSleepToggle = document.getElementById('tabsleep-toggle');
        const tabSleepMins = document.getElementById('tabsleep-mins');
        if (tabSleepToggle) {
            tabSleepToggle.checked = settings.tabSleepEnabled !== false;
            tabSleepToggle.addEventListener('change', async () => {
                await save('tabSleepEnabled', tabSleepToggle.checked);
                showToast(tabSleepToggle.checked ? 'Tab sleeping enabled' : 'Tab sleeping disabled');
            });
        }
        if (tabSleepMins) {
            tabSleepMins.value = Number(settings.tabSleepMinutes) || 30;
            tabSleepMins.addEventListener('change', async () => {
                const v = Math.max(5, Math.min(480, parseInt(tabSleepMins.value, 10) || 30));
                tabSleepMins.value = v;
                await save('tabSleepMinutes', v);
            });
        }
        const archiveHours = document.getElementById('archive-hours');
        if (archiveHours) {
            archiveHours.value = String([0, 12, 24, 168].includes(Number(settings.tabArchiveHours)) ? Number(settings.tabArchiveHours) : 0);
            archiveHours.addEventListener('change', async () => {
                await save('tabArchiveHours', Number(archiveHours.value) || 0);
            });
        }
        const gpuToggle = document.getElementById('gpu-toggle');
        const gpuRelaunchRow = document.getElementById('gpu-relaunch-row');
        if (gpuToggle) {
            gpuToggle.checked = settings.hardwareAcceleration !== false;
            let launchedWith = gpuToggle.checked;
            window.userData.gpuLaunchedWith?.().then((v) => {
                launchedWith = v !== false;
                gpuRelaunchRow?.classList.toggle('hidden', gpuToggle.checked === launchedWith);
            }).catch((e) => window.northstarLog?.debug('settings', 'gpu state: ' + e));
            gpuToggle.addEventListener('change', async () => {
                await save('hardwareAcceleration', gpuToggle.checked);
                gpuRelaunchRow?.classList.toggle('hidden', gpuToggle.checked === launchedWith);
            });
            document.getElementById('gpu-relaunch')?.addEventListener('click', () => window.userData.relaunch());
        }
        const miniPlayerToggle = document.getElementById('miniplayer-toggle');
        if (miniPlayerToggle) {
            miniPlayerToggle.checked = settings.miniPlayerEnabled !== false;
            miniPlayerToggle.addEventListener('change', async () => {
                await save('miniPlayerEnabled', miniPlayerToggle.checked);
                showToast(miniPlayerToggle.checked ? 'Mini player enabled' : 'Mini player disabled');
            });
        }
    };
})(window);
