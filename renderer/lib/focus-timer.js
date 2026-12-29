/**
 * Browser chrome — the compact and focus buttons and the Pomodoro timer.
 *
 * Split out of renderer/renderer.js. Classic script, no bundler: it registers
 * a factory on `window.Northstar` that renderer.js calls before its init
 * sequence (CLAUDE.md invariant 2); `init()` runs in that sequence.
 *
 * `ctx` (from renderer.js):
 *   getPomSetting(key, fallback)   a numeric Pomodoro setting, read at init
 *   releaseFocusToPage(btn)        hand focus back to the page after a click
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createFocusTimer = function createFocusTimer(ctx) {
        const { getPomSetting, releaseFocusToPage } = ctx;
        function init() {
            document.getElementById('compact-btn')?.addEventListener('click', (e) => {
                try { window.tabsUI.toggleCompact(); } catch (err) { window.northstarLog?.debug('renderer', 'initFocusModeAndPomodoro: ' + err); }
                releaseFocusToPage(e.currentTarget);
            });
            const focusBtn = document.getElementById('focus-btn');
            const utilityBar = document.getElementById('utility-bar');
            const pill = document.getElementById('pomodoro-pill');
            const pillTime = document.getElementById('pill-time');
            const pillRingFill = document.getElementById('pill-ring-fill');
            const pillPhaseDot = document.getElementById('pill-phase-dot');
            const overlay = document.getElementById('pomodoro-overlay');
            const phaseLabelEl = document.getElementById('pomodoro-phase');
            const timeEl = document.getElementById('pomodoro-time');
            const startBtn = document.getElementById('pomodoro-start');
            const skipBtn = document.getElementById('pomodoro-skip');
            const resetBtn = document.getElementById('pomodoro-reset');
            const sessionDots = document.getElementById('pomodoro-sessions');
            const closeBtn = document.getElementById('pomodoro-close');
            // Config from settings (seconds)
            const FOCUS_SECONDS = getPomSetting('pomWork', 25) * 60;
            const SHORT_BREAK_SECONDS = getPomSetting('pomShortBreak', 5) * 60;
            const LONG_BREAK_SECONDS = getPomSetting('pomLongBreak', 15) * 60;
            const SESSIONS_PER_ROUND = getPomSetting('pomSessions', 4);
            const RING_LENGTH = 2 * Math.PI * 11; // pill ring r=11
            let timerState = {
                phase: 'focus', running: false, elapsed: 0,
                total: FOCUS_SECONDS, sessionsDone: 0, timer: null, shown: false,
            };
            function showPill() {
                if (timerState.shown)
                    return;
                timerState.shown = true;
                pill.classList.remove('hidden');
                utilityBar.classList.add('pomodoro-active');
            }
            function hidePill() {
                timerState.shown = false;
                pill.classList.add('hidden');
                utilityBar.classList.remove('pomodoro-active');
            }
            function updateTimer() {
                const remaining = Math.max(0, timerState.total - timerState.elapsed);
                const mins = String(Math.floor(remaining / 60)).padStart(2, '0');
                const secs = String(remaining % 60).padStart(2, '0');
                const timeStr = `${mins}:${secs}`;
                const isFocus = timerState.phase === 'focus';
                const phaseLabel = isFocus
                    ? 'Focus'
                    : (timerState.sessionsDone % SESSIONS_PER_ROUND === 0 ? 'Long Break' : 'Short Break');
                pillTime.textContent = timeStr;
                pillRingFill.style.strokeDashoffset = String(RING_LENGTH * (timerState.elapsed / timerState.total));
                // SVG elements: className is read-only (throws in strict mode) — use setAttribute.
                pillRingFill.setAttribute('class', 'pill-ring-fill' + (isFocus ? '' : ' break'));
                pillPhaseDot.setAttribute('class', 'pill-phase-dot' + (isFocus ? '' : ' break'));
                timeEl.textContent = timeStr;
                phaseLabelEl.textContent = phaseLabel;
                phaseLabelEl.className = 'pomodoro-phase' + (isFocus ? '' : ' break');
                startBtn.textContent = timerState.running ? 'Pause' : 'Start';
                sessionDots.innerHTML = '';
                for (let i = 0; i < SESSIONS_PER_ROUND; i++) {
                    const dot = document.createElement('div');
                    dot.className = 'pom-session-dot' + (i < (timerState.sessionsDone % SESSIONS_PER_ROUND) ? ' done' : '');
                    sessionDots.appendChild(dot);
                }
            }
            async function setFocusActive(active) {
                const current = await window.focusMode.getState();
                if (current !== active)
                    await window.focusMode.toggle();
                focusBtn.classList.toggle('active', active);
            }
            async function startNextPhase() {
                if (timerState.phase === 'focus') {
                    timerState.sessionsDone++;
                    timerState.phase = 'break';
                    timerState.total = (timerState.sessionsDone % SESSIONS_PER_ROUND === 0) ? LONG_BREAK_SECONDS : SHORT_BREAK_SECONDS;
                    await setFocusActive(false);
                }
                else {
                    timerState.phase = 'focus';
                    timerState.total = FOCUS_SECONDS;
                    await setFocusActive(true);
                }
                timerState.elapsed = 0;
                timerState.running = true;
                updateTimer();
            }
            function tick() {
                timerState.elapsed++;
                if (timerState.elapsed >= timerState.total) {
                    clearInterval(timerState.timer);
                    timerState.timer = null;
                    timerState.running = false;
                    startNextPhase().then(() => {
                        if (timerState.running)
                            timerState.timer = setInterval(tick, 1000);
                    });
                }
                else {
                    updateTimer();
                }
            }
            function openOverlay() { updateTimer(); overlay.classList.remove('hidden'); window.focusMode.overlayOpen(); }
            function closeOverlay() { overlay.classList.add('hidden'); window.focusMode.overlayClose(); }
            startBtn.addEventListener('click', () => {
                if (timerState.running) {
                    clearInterval(timerState.timer);
                    timerState.timer = null;
                    timerState.running = false;
                }
                else {
                    timerState.running = true;
                    timerState.timer = setInterval(tick, 1000);
                }
                updateTimer();
            });
            skipBtn.addEventListener('click', () => {
                clearInterval(timerState.timer);
                timerState.timer = null;
                timerState.running = false;
                startNextPhase().then(() => { if (timerState.running)
                    timerState.timer = setInterval(tick, 1000); });
            });
            resetBtn.addEventListener('click', async () => {
                clearInterval(timerState.timer);
                Object.assign(timerState, { timer: null, running: false, elapsed: 0, phase: 'focus', total: FOCUS_SECONDS, sessionsDone: 0 });
                updateTimer();
                closeOverlay();
                hidePill();
                if (await window.focusMode.getState()) {
                    await window.focusMode.toggle();
                    focusBtn.classList.remove('active');
                }
            });
            closeBtn.addEventListener('click', closeOverlay);
            pill.addEventListener('click', openOverlay);
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && !overlay.classList.contains('hidden'))
                    closeOverlay();
            });
            focusBtn.addEventListener('click', async () => {
                const active = await window.focusMode.toggle();
                focusBtn.classList.toggle('active', active);
                if (active) {
                    showPill();
                    if (!timerState.running) {
                        timerState.running = true;
                        timerState.timer = setInterval(tick, 1000);
                    }
                    updateTimer();
                }
                else {
                    clearInterval(timerState.timer);
                    Object.assign(timerState, { timer: null, running: false, elapsed: 0, phase: 'focus', total: FOCUS_SECONDS, sessionsDone: 0 });
                    hidePill();
                    updateTimer();
                }
            });
            window.focusMode.onChanged((active) => focusBtn.classList.toggle('active', active));
            window.focusMode.getState().then(active => focusBtn.classList.toggle('active', active));
            updateTimer();
        }
        return { init };
    };
})(typeof window !== 'undefined' ? window : globalThis);
