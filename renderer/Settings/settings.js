"use strict";
(() => {
    document.addEventListener('DOMContentLoaded', async () => {
        let settings = {};
        try {
            settings = await window.northstarSettings.get();
        }
        catch (e) { window.northstarLog?.debug('settings', 'settings: ' + e); }
        const navItems = document.querySelectorAll('.nav-item');
        const sections = document.querySelectorAll('.section');
        const VALID = ['general', 'appearance', 'focus', 'privacy', 'profiles', 'passwords', 'extensions', 'shortcuts', 'data', 'import', 'about'];
        function activateSection(section) {
            if (!VALID.includes(section))
                section = 'general';
            navItems.forEach(n => n.classList.toggle('active', n.dataset.section === section));
            sections.forEach(s => s.classList.remove('active'));
            const el = document.getElementById('section-' + section);
            if (el)
                el.classList.add('active');
            save('settingsPage', section);
        }
        function sectionFromHash() {
            const h = (location.hash || '').replace(/^#/, '').toLowerCase();
            return VALID.includes(h) ? h : null;
        }
        // the url wins, then the section you had open last
        const initial = sectionFromHash() || settings.settingsPage || 'general';
        // 'general' has no hash. setting it for the others updates the address bar
        if (initial !== 'general' && (location.hash || '').replace(/^#/, '') !== initial)
            location.hash = initial;
        activateSection(initial);
        // Enter or Space opens a section, up and down move between them
        const navList = [...navItems];
        const markCurrent = () => navList.forEach(i => {
            if (i.classList.contains('active')) i.setAttribute('aria-current', 'page');
            else i.removeAttribute('aria-current');
        });
        navList.forEach((item, n) => {
            item.tabIndex = 0;
            item.setAttribute('role', 'link');
            item.setAttribute('aria-label', item.textContent.trim());
            item.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    item.click();
                }
                else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    navList[(n + (e.key === 'ArrowDown' ? 1 : navList.length - 1)) % navList.length].focus();
                }
            });
        });
        markCurrent();
        window.addEventListener('hashchange', () => setTimeout(markCurrent, 0));
        navItems.forEach(item => {
            item.addEventListener('click', () => {
                setTimeout(markCurrent, 0);
                const s = item.dataset.section;
                if (s === 'general') {
                    if (location.hash)
                        location.hash = '';
                    else
                        activateSection('general');
                }
                else
                    location.hash = s;
            });
        });
        window.addEventListener('hashchange', () => activateSection(sectionFromHash() || 'general'));
        let toastTimer;
        function showToast(msg) {
            const t = document.getElementById('toast');
            t.textContent = msg;
            t.classList.add('show');
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
        }
        async function save(key, value) {
            try {
                await window.northstarSettings.set(key, value);
            }
            catch (e) { window.northstarLog?.debug('settings', 'save: ' + e); }
        }

        const parts = window.Northstar;
        parts.initGeneralSettings({ settings, save, showToast });
        parts.initSearchEngineSettings({ settings, save, showToast });
        parts.initSpellcheckSettings({ showToast });
        parts.initAppearanceSettings({ settings, save, showToast });
        parts.initFocusSettings({ settings, save, showToast });
        parts.initPrivacySettings({ settings, save, showToast });
        parts.initPasswordSettings();
        parts.initExtensionSettings({ showToast });
        parts.initImportSettings({ showToast });
        parts.initDataSettings({ settings, save, showToast });
        parts.initProfileSettings({ showToast });
        parts.initAboutSettings({ settings, save, showToast });
        parts.initShortcutSettings({ settings, save, showToast });
    });
})();
