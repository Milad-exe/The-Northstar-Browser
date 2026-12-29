// asks for a name in a small dialog
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    // onSave only runs if the user confirms
    function promptForText(title, value, onSave) {
        const modal = document.getElementById('text-prompt');
        const input = document.getElementById('tp-input');
        const titleEl = document.getElementById('tp-title');
        if (!modal || !input)
            return;
        titleEl.textContent = title;
        input.value = value || '';
        modal.classList.remove('hidden');
        // the page is drawn above the chrome, so it has to get out of the way
        try { window.focusMode.overlayOpen(); }
        catch (e) { window.northstarLog?.debug('renderer', 'promptForText: ' + e); }
        // the page had the focus
        try { window.tabsUI.focusChrome(); }
        catch (e) { window.northstarLog?.debug('renderer', 'promptForText focus: ' + e); }
        input.focus();
        input.select();
        const close = () => {
            modal.classList.add('hidden');
            try { window.focusMode.overlayClose(); }
            catch (e) { window.northstarLog?.debug('renderer', 'promptForText: ' + e); }
            document.getElementById('tp-save').removeEventListener('click', save);
            document.getElementById('tp-cancel').removeEventListener('click', close);
            input.removeEventListener('keydown', onKey);
        };
        const save = () => { const v = input.value.trim(); close(); if (v) onSave(v); };
        const onKey = (e) => {
            if (e.key === 'Enter') { e.preventDefault(); save(); }
            if (e.key === 'Escape') { e.preventDefault(); close(); }
        };
        document.getElementById('tp-save').addEventListener('click', save);
        document.getElementById('tp-cancel').addEventListener('click', close);
        input.addEventListener('keydown', onKey);
    }
    root.Northstar.promptForText = promptForText;
})(window);
