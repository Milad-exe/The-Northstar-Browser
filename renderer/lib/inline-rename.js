// rename a tab or folder right in the strip
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    // Enter or blur saves, Escape cancels
    function startInlineEdit(btn, initial, commit) {
        const label = btn.querySelector('.tab-title');
        if (!label || btn.classList.contains('renaming'))
            return;
        btn.classList.add('renaming');
        const input = document.createElement('input');
        input.className = 'folder-rename-input';
        input.value = initial || '';
        input.maxLength = 300;
        label.replaceWith(input);
        try { window.tabsUI.focusChrome(); } catch (e) { window.northstarLog?.debug('renderer', 'startInlineEdit: ' + e); }
        input.focus(); input.select();
        const done = (save) => {
            if (!btn.classList.contains('renaming'))
                return;
            btn.classList.remove('renaming');
            const val = input.value;
            input.replaceWith(label);
            if (save) commit(val);
        };
        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') done(true);
            if (e.key === 'Escape') done(false);
        });
        input.addEventListener('blur', () => done(true));
    }
    function startTabRename(btn, idx) {
        const label = btn.querySelector('.tab-title');
        if (!label || btn.classList.contains('renaming'))
            return;
        btn.classList.add('renaming');
        const input = document.createElement('input');
        input.className = 'folder-rename-input';
        input.value = label.textContent;
        const before = input.value;
        input.maxLength = 60;
        label.replaceWith(input);
        try { window.tabsUI.focusChrome(); } catch (e) { window.northstarLog?.debug('renderer', 'startTabRename: ' + e); }
        input.focus(); input.select();
        const done = (save) => {
            if (!btn.classList.contains('renaming'))
                return;
            btn.classList.remove('renaming');
            const val = input.value;
            input.replaceWith(label);
            // unchanged means it keeps following the page's title
            if (save && val !== before) window.tab.setLabel(idx, val);
        };
        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') done(true);
            if (e.key === 'Escape') done(false);
        });
        input.addEventListener('blur', () => done(true));
    }
    function startFolderRename(h, id) {
        const name = h.querySelector('.folder-name');
        if (!name || h.classList.contains('renaming')) return;
        h.classList.add('renaming');
        const cur = name.textContent;
        const input = document.createElement('input');
        input.className = 'folder-rename-input'; input.value = cur; input.maxLength = 40;
        name.replaceWith(input);
        // otherwise you see a caret but the keys go to the page
        try { window.tabsUI.focusChrome(); } catch (e) { window.northstarLog?.debug('renderer', 'startFolderRename: ' + e); }
        input.focus(); input.select();
        const done = (save) => {
            if (!h.classList.contains('renaming')) return;
            h.classList.remove('renaming');
            const span = document.createElement('span'); span.className = 'folder-name';
            const val = input.value.trim();
            span.textContent = (save && val) ? val : cur;
            input.replaceWith(span);
            if (save && val && val !== cur) window.folders.rename(id, val);
        };
        input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
        input.addEventListener('blur', () => done(true));
    }
    root.Northstar.inlineRename = { edit: startInlineEdit, tab: startTabRename, folder: startFolderRename };
})(window);
