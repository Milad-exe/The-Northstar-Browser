(() => {
    'use strict';
    const role = window.splitUI?.role?.() || 'divider';
    const divider = document.getElementById('divider');
    const handle = document.getElementById('handle');
    let markCurrent = null;

    if (role === 'divider') {
        divider.classList.remove('hidden');
        // the pointer leaves this 14px strip right away, so main follows the drag and
        // this only starts and stops it
        divider.addEventListener('pointerdown', (e) => {
            if (e.button !== 0)
                return;
            e.preventDefault();
            document.body.classList.add('dragging');
            window.splitUI.resizeStart();
        });
        const stop = () => {
            if (!document.body.classList.contains('dragging'))
                return;
            document.body.classList.remove('dragging');
            window.splitUI.resizeEnd();
        };
        document.addEventListener('pointerup', stop);
        document.addEventListener('pointercancel', stop);
        window.addEventListener('blur', stop);
    }
    else {
        const pane = role === 'pane1' ? 1 : 0;
        handle.classList.remove('hidden');
        for (const btn of handle.querySelectorAll('.dir')) {
            btn.addEventListener('click', () => window.splitUI.move(pane, btn.dataset.dir));
        }
        markCurrent = (orient) => {
            const cur = orient === 'col' ? (pane === 0 ? 'top' : 'bottom') : (pane === 0 ? 'left' : 'right');
            for (const btn of handle.querySelectorAll('.dir'))
                btn.classList.toggle('current', btn.dataset.dir === cur);
        };
        markCurrent('row');
    }

    window.splitUI?.onOrient?.((o) => {
        const orient = o === 'col' ? 'col' : 'row';
        document.body.dataset.orient = orient;
        markCurrent?.(orient);
    });
})();
