// the bar above the page for updates, restored tabs and other messages
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createNotices = function createNotices(ctx) {
        const { bookmarks, isPrivateWindow, translate } = ctx;
        const noticeBar = document.getElementById('notice-bar');
        const noticeText = document.getElementById('notice-text');
        const noticePrimary = document.getElementById('notice-primary');
        const noticeDismiss = document.getElementById('notice-dismiss');
        let noticeCurrent = null;

        function hideNotice(remember) {
            if (remember && noticeCurrent?.id) {
                try { window.electronAPI.dismissNotice(noticeCurrent.id); }
                catch (e) { window.northstarLog?.debug('renderer', 'dismissNotice: ' + e); }
            }
            const back = noticeCurrent?.over;
            noticeCurrent = null;
            noticeBar?.classList.add('hidden');
            bookmarks.reportHeight();
            if (back) showNotice(back);
        }
        // dismissals are remembered by `id`, w/o an action it only gets a dismiss button
        function showNotice(n) {
            if (!noticeBar || !n || !n.text)
                return;
            // a `hold` notice stays until it's answered, the next one waits
            if (noticeCurrent?.hold && !n.forMs) {
                noticeCurrent.over = n;
                return;
            }
            // forMs: goes away by itself and brings back the one it covered
            if (n.forMs) {
                n.over = noticeCurrent?.forMs ? noticeCurrent.over : noticeCurrent;
                setTimeout(() => { if (noticeCurrent === n) hideNotice(false); }, n.forMs);
            }
            noticeCurrent = n;
            noticeText.textContent = n.text;
            noticeBar.classList.toggle('has-icon', !!n.icon);
            const hasAction = !!(n.action && typeof n.onAction === 'function');
            noticePrimary.textContent = n.action || '';
            noticePrimary.hidden = !hasAction;
            noticeBar.classList.remove('hidden');
            bookmarks.reportHeight();
        }
        noticePrimary?.addEventListener('click', () => {
            const n = noticeCurrent;
            // clicking the action counts as answered too
            hideNotice(true);
            try { n?.onAction?.(); }
            catch (e) { window.northstarLog?.debug('renderer', 'notice action: ' + e); }
        });
        noticeDismiss?.addEventListener('click', () => {
            const n = noticeCurrent;
            hideNotice(true);
            n?.onDismiss?.();
        });

        // has no id on purpose, so it asks again next launch
        let updateNoticeShown = null;
        function applyUpdateState(s) {
            const ready = s?.status === 'ready';
            document.getElementById('menu-btn')?.classList.toggle('has-update', ready);
            if (ready && updateNoticeShown !== s.latest) {
                updateNoticeShown = s.latest;
                showNotice({
                    icon: true,
                    text: translate('notice.updateReady', 'Northstar {v} is ready to install. Your tabs reopen after the relaunch.').replace('{v}', s.latest || ''),
                    action: translate('notice.relaunch', 'Relaunch'),
                    onAction: () => window.electronAPI.installUpdate?.(),
                });
            }
        }
        function initNotices() {
            // ask once at startup too, an update can be ready before this window is
            try {
                window.electronAPI.updateState?.().then(applyUpdateState).catch(() => { });
                window.electronAPI.onUpdateState?.(applyUpdateState);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'update state: ' + e); }
            try {
                window.electronAPI.pendingNotices?.().then((list) => {
                    const n = (list || [])[0];
                    if (n?.id === 'reopen-tabs') {
                        const one = n.count === 1;
                        showNotice({
                            hold: true,
                            over: noticeCurrent,
                            text: (one ? translate('notice.lostTab', 'Northstar closed unexpectedly. Reopen your tab?')
                                : translate('notice.lostTabs', 'Northstar closed unexpectedly. Reopen your {count} tabs?')).replace('{count}', n.count),
                            action: one ? translate('notice.reopenTab', 'Reopen tab') : translate('notice.reopenTabs', 'Reopen tabs'),
                            onAction: () => window.electronAPI.answerLostTabs(true),
                            onDismiss: () => window.electronAPI.answerLostTabs(false),
                        });
                        return;
                    }
                    // private windows are throwaway, so don't ask there
                    if (n?.id === 'default-browser' && !isPrivateWindow) {
                        showNotice({
                            id: 'default-browser',
                            text: translate('notice.defaultBrowser', 'Make Northstar your default browser?'),
                            action: translate('notice.makeDefault', 'Make default'),
                            onAction: () => window.electronAPI.makeDefaultBrowser?.(),
                        });
                    }
                }).catch(() => { });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initNotices: ' + e); }
            // explains why a tab just opened, no id since the next network is a new question
            try {
                window.electronAPI.onNotice?.((n) => {
                    if (!n) return;
                    showNotice({ text: n.text, action: n.action || '', onAction: n.onAction });
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'onNotice: ' + e); }
        }
        return { init: initNotices, show: showNotice };
    };
})(window);
