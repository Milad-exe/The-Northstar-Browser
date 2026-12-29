(() => {
    'use strict';
    document.getElementById('close-btn')?.addEventListener('click', () => window.glanceBar?.close());
    const openBtn = document.getElementById('open-tab');
    if (openBtn) {
        const isMac = window.glanceBar?.platform === 'darwin';
        openBtn.title = isMac ? 'Expand into this tab (⌘↵)' : 'Expand into this tab (Ctrl+Enter)';
        openBtn.addEventListener('click', () => window.glanceBar?.promote());
    }
})();
