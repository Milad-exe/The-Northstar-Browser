// distraction blocking and the focus timer
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initFocusSettings = function initFocusSettings({ settings, save, showToast }) {
        const shortformToggle = document.getElementById('shortform-toggle');
        shortformToggle.checked = !!settings.blockShortform;
        shortformToggle.addEventListener('change', async () => {
            await save('blockShortform', shortformToggle.checked);
            showToast(shortformToggle.checked ? 'Distraction blocking enabled' : 'Distraction blocking disabled');
        });
        const fields = {
            'pom-work': { key: 'pomWork', min: 1, max: 120 },
            'pom-short': { key: 'pomShortBreak', min: 1, max: 60 },
            'pom-long': { key: 'pomLongBreak', min: 1, max: 120 },
            'pom-sessions': { key: 'pomSessions', min: 1, max: 10 },
        };
        for (const [id, { key, min, max }] of Object.entries(fields)) {
            const input = document.getElementById(id);
            input.value = settings[key] ?? input.min;
            input.addEventListener('change', async () => {
                let v = parseInt(input.value, 10);
                if (isNaN(v))
                    v = parseInt(input.min, 10);
                v = Math.max(min, Math.min(max, v));
                input.value = v;
                await save(key, v);
                showToast('Timer updated');
            });
        }
    };
})(window);
