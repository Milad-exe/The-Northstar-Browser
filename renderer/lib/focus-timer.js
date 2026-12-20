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
            const pomPill = document.getElementById('pomodoro-pill');
            const pillTime = document.getElementById('pill-time');
            const pillRingFill = document.getElementById('pill-ring-fill');
            const pillPhaseDot = document.getElementById('pill-phase-dot');
            const pomOverlay = document.getElementById('pomodoro-overlay');
            const pomPhase = document.getElementById('pomodoro-phase');
            const pomTime = document.getElementById('pomodoro-time');
            const pomStartBtn = document.getElementById('pomodoro-start');
            const pomSkipBtn = document.getElementById('pomodoro-skip');
            const pomResetBtn = document.getElementById('pomodoro-reset');
            const pomSessions = document.getElementById('pomodoro-sessions');
            const pomCloseBtn = document.getElementById('pomodoro-close');
            // Config from settings (seconds)
            const POM_FOCUS = getPomSetting('pomWork', 25) * 60;
            const POM_SHORT = getPomSetting('pomShortBreak', 5) * 60;
            const POM_LONG = getPomSetting('pomLongBreak', 15) * 60;
            const POM_SESSIONS = getPomSetting('pomSessions', 4);
            const RING_CIRC = 2 * Math.PI * 11; // pill ring r=11
            let pom = {
                phase: 'focus', running: false, elapsed: 0,
                total: POM_FOCUS, sessionsDone: 0, timer: null, shown: false,
            };
            function pomShowPill() {
                if (pom.shown)
                    return;
                pom.shown = true;
                pomPill.classList.remove('hidden');
                utilityBar.classList.add('pomodoro-active');
            }
            function pomHidePill() {
                pom.shown = false;
                pomPill.classList.add('hidden');
                utilityBar.classList.remove('pomodoro-active');
            }
            function pomUpdateUI() {
                const remaining = Math.max(0, pom.total - pom.elapsed);
                const mins = String(Math.floor(remaining / 60)).padStart(2, '0');
                const secs = String(remaining % 60).padStart(2, '0');
                const timeStr = `${mins}:${secs}`;
                const isFocus = pom.phase === 'focus';
                const phaseLabel = isFocus
                    ? 'Focus'
                    : (pom.sessionsDone % POM_SESSIONS === 0 ? 'Long Break' : 'Short Break');
                pillTime.textContent = timeStr;
                pillRingFill.style.strokeDashoffset = String(RING_CIRC * (pom.elapsed / pom.total));
                // SVG elements: className is read-only (throws in strict mode) — use setAttribute.
                pillRingFill.setAttribute('class', 'pill-ring-fill' + (isFocus ? '' : ' break'));
                pillPhaseDot.setAttribute('class', 'pill-phase-dot' + (isFocus ? '' : ' break'));
                pomTime.textContent = timeStr;
                pomPhase.textContent = phaseLabel;
                pomPhase.className = 'pomodoro-phase' + (isFocus ? '' : ' break');
                pomStartBtn.textContent = pom.running ? 'Pause' : 'Start';
                pomSessions.innerHTML = '';
                for (let i = 0; i < POM_SESSIONS; i++) {
                    const dot = document.createElement('div');
                    dot.className = 'pom-session-dot' + (i < (pom.sessionsDone % POM_SESSIONS) ? ' done' : '');
                    pomSessions.appendChild(dot);
                }
            }
            async function pomSetFocusActive(active) {
                const current = await window.focusMode.getState();
                if (current !== active)
                    await window.focusMode.toggle();
                focusBtn.classList.toggle('active', active);
            }
            async function pomAdvancePhase() {
                if (pom.phase === 'focus') {
                    pom.sessionsDone++;
                    pom.phase = 'break';
                    pom.total = (pom.sessionsDone % POM_SESSIONS === 0) ? POM_LONG : POM_SHORT;
                    await pomSetFocusActive(false);
                }
                else {
                    pom.phase = 'focus';
                    pom.total = POM_FOCUS;
                    await pomSetFocusActive(true);
                }
                pom.elapsed = 0;
                pom.running = true;
                pomUpdateUI();
            }
            function pomTick() {
                pom.elapsed++;
                if (pom.elapsed >= pom.total) {
                    clearInterval(pom.timer);
                    pom.timer = null;
                    pom.running = false;
                    pomAdvancePhase().then(() => {
                        if (pom.running)
                            pom.timer = setInterval(pomTick, 1000);
                    });
                }
                else {
                    pomUpdateUI();
                }
            }
            function pomOpenOverlay() { pomUpdateUI(); pomOverlay.classList.remove('hidden'); window.focusMode.overlayOpen(); }
            function pomCloseOverlay() { pomOverlay.classList.add('hidden'); window.focusMode.overlayClose(); }
            pomStartBtn.addEventListener('click', () => {
                if (pom.running) {
                    clearInterval(pom.timer);
                    pom.timer = null;
                    pom.running = false;
                }
                else {
                    pom.running = true;
                    pom.timer = setInterval(pomTick, 1000);
                }
                pomUpdateUI();
            });
            pomSkipBtn.addEventListener('click', () => {
                clearInterval(pom.timer);
                pom.timer = null;
                pom.running = false;
                pomAdvancePhase().then(() => { if (pom.running)
                    pom.timer = setInterval(pomTick, 1000); });
            });
            pomResetBtn.addEventListener('click', async () => {
                clearInterval(pom.timer);
                Object.assign(pom, { timer: null, running: false, elapsed: 0, phase: 'focus', total: POM_FOCUS, sessionsDone: 0 });
                pomUpdateUI();
                pomCloseOverlay();
                pomHidePill();
                if (await window.focusMode.getState()) {
                    await window.focusMode.toggle();
                    focusBtn.classList.remove('active');
                }
            });
            pomCloseBtn.addEventListener('click', pomCloseOverlay);
            pomPill.addEventListener('click', pomOpenOverlay);
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && !pomOverlay.classList.contains('hidden'))
                    pomCloseOverlay();
            });
            focusBtn.addEventListener('click', async () => {
                const active = await window.focusMode.toggle();
                focusBtn.classList.toggle('active', active);
                if (active) {
                    pomShowPill();
                    if (!pom.running) {
                        pom.running = true;
                        pom.timer = setInterval(pomTick, 1000);
                    }
                    pomUpdateUI();
                }
                else {
                    clearInterval(pom.timer);
                    Object.assign(pom, { timer: null, running: false, elapsed: 0, phase: 'focus', total: POM_FOCUS, sessionsDone: 0 });
                    pomHidePill();
                    pomUpdateUI();
                }
            });
            window.focusMode.onChanged((active) => focusBtn.classList.toggle('active', active));
            window.focusMode.getState().then(active => focusBtn.classList.toggle('active', active));
            pomUpdateUI();
        }
        return { init };
    };
})(typeof window !== 'undefined' ? window : globalThis);
