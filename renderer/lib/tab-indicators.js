// what's going on in a tab: loading, sound, recording, the reload countdown
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabIndicators = function createTabIndicators(ctx) {
        const { tabs, tabLoading, tabsContainer, folderState, activeTab, toolbar } = ctx;
        const stripOrderLib = window.Northstar.stripOrder;
        const autoReloads = new Map(); // tabIndex -> time of the next reload (ms)
        let autoReloadClock = null;
        function paintAutoReload() {
            const now = Date.now();
            for (const [index, nextAt] of autoReloads) {
                const btn = tabs.get(index);
                if (!btn) { autoReloads.delete(index); continue; }
                let badge = btn.querySelector('.tab-reload-countdown');
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'tab-reload-countdown';
                    btn.insertBefore(badge, btn.querySelector('.tab-close'));
                }
                const s = Math.max(0, Math.ceil((nextAt - now) / 1000));
                badge.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
                badge.title = '';
                badge.setAttribute('aria-label', `Reloads in ${s} seconds`);
            }
            if (!autoReloads.size && autoReloadClock) {
                clearInterval(autoReloadClock);
                autoReloadClock = null;
            }
        }
        function initAutoReloadCountdown() {
            window.tab.onAutoReload?.(({ index, secs, nextAt }) => {
                index = Number(index);
                if (secs && nextAt)
                    autoReloads.set(index, nextAt);
                else {
                    autoReloads.delete(index);
                    tabs.get(index)?.querySelector('.tab-reload-countdown')?.remove();
                }
                paintAutoReload();
                if (autoReloads.size && !autoReloadClock)
                    autoReloadClock = setInterval(paintAutoReload, 1000);
            });
        }

        // r=7 so the circumference is ~44, the CSS dasharray relies on it
        // rotate the wrapper and not the svg, an svg animates on the main thread
        const THROBBER_SVG = '<span class="tab-throbber" aria-hidden="true"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg></span>';
        function setTabLoading(index, loading, phase = 'loading') {
            if (loading)
                tabLoading.add(index);
            else
                tabLoading.delete(index);
            const btn = tabs.get(index);
            if (btn) {
                btn.classList.toggle('loading', !!loading);
                // 'waiting' until the server responds, then 'loading'
                btn.classList.toggle('waiting', !!loading && phase === 'waiting');
                // a reload brings back a sleeping or crashed tab
                if (loading)
                    btn.classList.remove('slept', 'crashed');
                let throbber = btn.querySelector('.tab-throbber');
                if (loading && !throbber) {
                    btn.insertAdjacentHTML('afterbegin', THROBBER_SVG);
                }
                else if (!loading && throbber) {
                    throbber.remove();
                }
            }
            if (index === activeTab())
                toolbar.updateReloadButton();
        }

        const INDICATOR_SVG = {
            audio: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.28 10.98Q2.28 8.98 4.28 8.98L4.6 8.98Q6.6 8.98 8.07 7.63L10.53 5.36Q12 4.01 12 6.01L12 17.99Q12 19.99 10.53 18.64L8.07 16.37Q6.6 15.02 4.6 15.02L4.28 15.02Q2.28 15.02 2.28 13.02Z"/><path d="M2.28 9.98Q2.28 8.98 3.28 8.98L5.6 8.98Q6.6 8.98 7.34 8.3L11.26 4.69Q12 4.01 12 5.01L12 18.99Q12 19.99 11.26 19.31L7.34 15.7Q6.6 15.02 5.6 15.02L3.28 15.02Q2.28 15.02 2.28 14.02ZM15.13 8.44A5.4 5.4 0 0 1 15.13 15.56M18.48 5.95A9.5 9.5 0 0 1 18.48 18.05"/></svg>',
            muted: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.28 10.98Q2.28 8.98 4.28 8.98L4.6 8.98Q6.6 8.98 8.07 7.63L10.53 5.36Q12 4.01 12 6.01L12 17.99Q12 19.99 10.53 18.64L8.07 16.37Q6.6 15.02 4.6 15.02L4.28 15.02Q2.28 15.02 2.28 13.02Z"/><path d="M2.28 9.98Q2.28 8.98 3.28 8.98L5.6 8.98Q6.6 8.98 7.34 8.3L11.26 4.69Q12 4.01 12 5.01L12 18.99Q12 19.99 11.26 19.31L7.34 15.7Q6.6 15.02 5.6 15.02L3.28 15.02Q2.28 15.02 2.28 14.02ZM15.78 8.98L21.72 15.02M21.72 8.98L15.78 15.02"/></svg>',
            mic: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M12 2.06A3.13 3.13 0 0 0 8.87 5.2L8.87 11.03A3.13 3.13 0 0 0 15.13 11.03L15.13 5.2A3.13 3.13 0 0 0 12 2.06Z"/><path d="M12 2.06A3.13 3.13 0 0 0 8.87 5.2L8.87 11.03A3.13 3.13 0 0 0 15.13 11.03L15.13 5.2A3.13 3.13 0 0 0 12 2.06ZM6.06 10.7L6.06 10.92A5.94 5.94 0 0 0 17.94 10.92L17.94 10.7M12 16.86L12 20.64M8 20.64L16 20.64"/></svg>',
            camera: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.28 8.06Q2.28 6.06 4.28 6.06L12.7 6.06Q14.7 6.06 14.7 8.06L14.7 15.94Q14.7 17.94 12.7 17.94L4.28 17.94Q2.28 17.94 2.28 15.94Z"/><path d="M2.28 8.06Q2.28 6.06 4.28 6.06L12.7 6.06Q14.7 6.06 14.7 8.06L14.7 15.94Q14.7 17.94 12.7 17.94L4.28 17.94Q2.28 17.94 2.28 15.94ZM14.7 10.16L19.45 7.39Q21.18 6.38 21.18 8.38L21.18 15.62Q21.18 17.62 19.45 16.61L14.7 13.84"/></svg>',
        };
        const INDICATOR_TITLE = {
            audio: 'Playing audio — click to mute',
            muted: 'Muted — click to unmute',
            mic: 'Using your microphone',
            camera: 'Using your camera',
        };
        function updateTabIndicator(index, d) {
            const btn = tabs.get(index);
            if (!btn)
                return;
            // the tab menu reads this, no other event has the muted flag
            btn.dataset.muted = d.muted ? '1' : '';
            let el = btn.querySelector('.tab-indicator');
            // recording beats audio, and a muted tab keeps its icon while something
            // plays so you can unmute it
            // stays through quiet parts, but only after it has been heard once
            btn._heard = !!d.audible || (!!btn._heard && !!d.playing);
            const kind = d.capture === 'camera' ? 'camera'
                : d.capture === 'mic' ? 'mic'
                    : d.muted && d.playing ? 'muted'
                        : btn._heard ? 'audio'
                            : null;
            btn.classList.toggle('has-indicator', !!kind);
            btn._indicator = kind;
            if (!kind) syncFolderSound();
            // an Essential's own row is hidden
            const tile = document.querySelector('.essential-tile[data-tab-index="' + index + '"]');
            if (tile) paintEssentialSound(tile, kind);
            if (!kind) {
                el?.remove();
                return;
            }
            if (!el) {
                el = document.createElement('span');
                el.className = 'tab-indicator';
                // click mutes the tab w/o switching to it
                el.addEventListener('click', (e) => {
                    if (el.dataset.kind !== 'audio' && el.dataset.kind !== 'muted')
                        return;
                    e.stopPropagation();
                    window.tab.toggleMute(index);
                });
                el.addEventListener('mousedown', (e) => e.stopPropagation());
                // before the close button, so all titles start at the same spot
                btn.insertBefore(el, btn.querySelector('.tab-close'));
            }
            if (el.dataset.kind !== kind) {
                el.dataset.kind = kind;
                el.innerHTML = INDICATOR_SVG[kind];
                el.classList.toggle('rec', kind === 'mic' || kind === 'camera');
                el.classList.toggle('clickable', kind === 'audio' || kind === 'muted');
                el.title = INDICATOR_TITLE[kind];
            }
            syncFolderSound();
        }
        // a collapsed folder shows the icon for its tabs, recording beats audio
        function syncFolderSound() {
            if (!tabsContainer || !folderState.assign)
                return;
            const kindByFolder = stripOrderLib.folderIndicators(folderState.assign, tabs);
            tabsContainer.querySelectorAll('.folder-header').forEach(h => {
                const kind = kindByFolder.get(h.dataset.folder) || null;
                let el = h.querySelector('.folder-sound');
                if (!kind) {
                    el?.remove();
                    return;
                }
                if (!el) {
                    el = document.createElement('span');
                    el.className = 'folder-sound';
                    el.setAttribute('aria-hidden', 'true');
                    h.insertBefore(el, h.querySelector('.folder-count'));
                }
                if (el.dataset.kind !== kind) {
                    el.dataset.kind = kind;
                    el.innerHTML = INDICATOR_SVG[kind];
                    el.classList.toggle('rec', kind === 'mic' || kind === 'camera');
                }
            });
        }
        // replaces the favicon while it plays, click mutes
        function paintEssentialSound(tile, kind) {
            let el = tile.querySelector('.ess-sound');
            tile.classList.toggle('has-sound', !!kind);
            tile.classList.toggle('is-muted', kind === 'muted');
            if (!kind) { el?.remove(); return; }
            if (!el) {
                el = document.createElement('button');
                el.type = 'button';
                el.className = 'ess-sound';
                el.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if ((el.dataset.kind === 'audio' || el.dataset.kind === 'muted') && tile.dataset.tabIndex)
                        window.tab.toggleMute(Number(tile.dataset.tabIndex));
                });
                tile.appendChild(el);
            }
            if (el.dataset.kind !== kind) {
                el.dataset.kind = kind;
                el.innerHTML = INDICATOR_SVG[kind];
                el.classList.toggle('rec', kind === 'mic' || kind === 'camera');
                el.setAttribute('aria-label', INDICATOR_TITLE[kind]);
            }
        }
        return {
            init: initAutoReloadCountdown,
            setLoading: setTabLoading,
            update: updateTabIndicator,
            syncFolderSound,
            paintEssentialSound,
        };
    };
})(window);
