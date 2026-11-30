# Native build — to do

What is left between the native (Rust/CEF) build and the Electron build, what
it does worse, and what could be better than either. Sizes: **S** an hour or
two, **M** a day or so, **L** several days or more. ROADMAP.md has the
background for each item (search the item's name).

State today (branch `rust-port`, 424 smoke checks with off-screen pages, 375 windowed): 297 of the 298 IPC channels the reused
preloads send are answered (the last, `ext:devtools.tabIdSync`, belongs to
DevTools-panel extensions below); 220 smoke checks and the unit tests pass on Windows 11. macOS and
Linux have never been built.

---

## 1. Still missing compared with Electron

### Extensions
- [x] **Badges and titles an extension sets while running** (`chrome.action.setBadgeText`, `setTitle`, `setIcon`): the toolbar shows only the manifest's title and icon. **M** — done: badges, colours, titles and setPopup read live (icons set with setIcon: no getter, not possible)
- [x] **`chrome.action.onClicked`** for an action with no popup: the click does nothing (the engine has no way to send it). **M–L** — not possible in CEF: Chromium fires it only from its own toolbar/browser windows; setPanelBehavior click works — now fires: the click wakes the extension's service worker and calls its own listeners over DevTools (no user gesture: listeners that open a side panel or popup fail) — and sidePanel.open / action.openPopup from the listener work (routed to the shell); activeTab can't be granted (no CEF or DevTools call)
- [x] **Installs, removals and switches apply only after a restart** (a notice says so). Electron applied them live. **L** (needs a runtime extension API CEF does not offer) — removals now apply at once; installs and switches still need a restart (CEF has no API) — re-verified impossible in CEF 156 (no extension API in include/; DevTools Extensions domain "not available"); a helper extension with `management` could switch one off live, not on — switches are live now (a built-in helper extension, chrome.management.setEnabled; every installed extension loads at startup); only a NEW install still needs a restart (no CEF API)
- [x] **The store's own "Add" button** does nothing; installs go through Settings. **M** — done: the store page installs through Northstar (applies at next start)
- [x] **Side panels set at run time** (`chrome.sidePanel.setOptions/setPanelBehavior`): only the manifest's `default_path` is used. **M** — done: setOptions / setPanelBehavior read live (sidePanel.open not picked up)
- [x] **DevTools-panel extensions** (`devtools-panel-open` answers "unavailable"; `ext:devtools.tabIdSync` is unhandled). **L** — done: they already work in the engine's DevTools window (F12)
- [x] **`chrome.identity.launchWebAuthFlow`** polyfill (ext-identity.js) has no native replacement — unverified. **M** — partly: silent / self-redirecting flows work; interactive ones wait (Chromium wants its own browser windows) — interactive flows work: the engine's waiting flow opens in a tab, and its chromiumapp.org redirect is handed back

### Pages and windows
- [x] **Page popups** (sign-in windows): shortcuts like Ctrl+W don't work in them, they close when the app quits (Electron kept running), and they don't appear in history or the tab UI. **M** — done: Ctrl+W/R/F5, Alt+←/→, Ctrl+P and "Copy address" in the system menu; visits go into history; they still close with the app (decided: they belong to their opener's page)
- [x] **Glance "expand" reloads the page** instead of adopting the preview, so scroll position is lost. **M** — done: the preview's own view becomes the tab's (page, scroll and history kept)
- [x] **Ads inside iframes** are only blocked by the network filter: cosmetic hiding, the JS-surface alignment and private-tab hardening run in the main frame only. **M** — done: the three page scripts run in every frame; subframes get no bridge
- [x] **Certificate errors in subresources** are just cancelled, and the warning page shows only in tabs (not in a glance). **S–M** — done: the glance shows the warning too; subresources stay blocked, as in Chrome
- [x] **Camera + microphone in one request** shows a single prompt (for the microphone) whose answer covers both. **S** — done: one prompt names both
- [x] **Right-click on the title-bar drag area** likely shows the OS system menu instead of the chrome's menu — unverified. **S** — done: the chrome's own menu, and a press there closes popups
- [x] **Web notifications**: whether CEF shows them at all here is untested; there is no notification host. **M** — done: CEF shows Chromium's own notification cards; the stored per-site decision now governs them (Windows toasts need a COM activator — not done)

### Settings, data, misc
- [x] **Default-browser prompt** (`notices:pending`): the installer now registers Northstar, so "Make default" can open Windows' default-apps page. **S** — done (installed builds only)
- [x] **Link and omnibox preconnect** (`link-preconnect`, `omnibox-preconnect`) are stubs. **S–M** — done: <link rel=preconnect> on link hover and new-tab typing; never in private
- [x] **Save page as** writes one MHTML file, not Electron's HTML + folder. **M** — done: "Web page, complete" (HTML + folder) and single-file MHTML
- [x] **Menu bar Edit commands** act on the active tab's focused frame only, not the chrome. **S** — done: they act on the surface that last had the keyboard
- [x] **Clearing data by time range**: the cache always goes whole (Electron was the same); cookies and storage are cleared per site visited in the range. **—** (engine limit) — better: cookies made in the range are deleted (as Chrome); the cache still goes whole — cache by range re-verified impossible in CEF/DevTools; a built-in helper extension (browsingData.removeCache) could do it — the cache too, by range (the helper's browsingData.removeCache({since})); whole-cache fallback for private windows
- [x] **Shield header removal** sets the header empty (CEF has no remove). **—** (engine limit) — done: headers are really removed; the referrer trimming that never ran now does
- [x] **Dormant containers** leave their folder on disk after GC. **S** — done: the folder is deleted, or swept at the next start
- [x] **A removed spell-check word** stays until the next launch. **S** — won't fix: CEF can add words but not remove them; it goes at the next launch
- [~] **Widevine** (some streaming video): CEF's CDM path is not set up. **L** — done (L3): the CDM arrives via the component updater; services that demand VMP signing (Netflix) refuse — needs a paid signing programme — VMP signing is an optional package.ps1 step (NORTHSTAR_VMP=1, castLabs EVS); needs the user's EVS sign-in, never run here
- [~] **Safari import**: once the macOS build exists. **M** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)

## 2. Works, but differently or worse

- [x] **Page-card corners are clipped, not anti-aliased**: Windows cuts the page window to a rounded pixel mask, so the curve's edge is stepped (menus and panels, which the OS rounds, are smooth). See §6 for a smooth fix. **—** — opt-in fix: NORTHSTAR_OSR=1 draws pages off-screen with anti-aliased corners; the default stays clipped (off-screen pages lack screen-reader access and drags to other apps) — off-screen pages are the default now (2026-11-27): anti-aliased corners; the windowed mode (offscreenPages:false / NORTHSTAR_OSR=0) stays stepped — nothing legitimate does better there
- [x] **Hung-page detection** is a 15 s watchdog ping; a page busy that long counts as hung even if you haven't typed into it (Chromium waits for unanswered input). **S** — done: only unanswered input counts, as in Chromium
- [x] **"Playing sound"** is reported by the page; media inside cross-origin iframes isn't seen. **M** — done: cross-origin iframes report too
- [x] **Split view and drag furniture is opaque** (views can't be transparent): the divider is exactly the gap, and the drop sheet shows a snapshot of the panes. **—** — not attempted with off-screen pages yet — see-through over live pages with off-screen pages (the default); still opaque in the windowed mode
- [x] **The glance backdrop is a snapshot**, so a page animating behind it freezes while the glance is open. **—** — with NORTHSTAR_OSR=1 the backdrop is see-through over the live page — live with off-screen pages (the default); a snapshot in the windowed mode
- [~] **Copy image / video frame to the clipboard** is Windows-only. **S** (per OS) — written for macOS/Linux (osascript, wl-copy/xclip); untested
- [~] **Console Ctrl+C / close saves the session** on Windows only. **S** (per OS) — written for macOS/Linux (signal-hook); untested
- [x] **Renderer processes are not sandboxed** (`no_sandbox`); Electron's tabs were. **M–L** — done: Chromium's sandbox via CEF's bootstrap exe (the app is now northstar.dll); renderers run at Untrusted integrity

## 3. Other operating systems (phase E4) — not started

Deferred (decided 2026-11-23): no macOS/Linux code until there is a machine (or WSL) to build and test it on.

- [~] Build on macOS and Linux at all (CEF helper app bundle on macOS). **L** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [~] Password store key: DPAPI → macOS Keychain / Linux Secret Service. **M** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [~] Browser-import locations per OS (and Safari on macOS). **M** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [~] Real-cursor polls (compact-mode peek, sidebar and divider drags, tab drags between windows) — Win32 today. **M** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [~] Rounded corners: menus/panels (macOS `NSWindow` layer radius; Linux needs a compositor) and the page card (macOS `NSView` child with `cornerRadius` — smooth; Linux X11 shape mask). **M** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [~] Smoke-run window capture per OS. **S** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [~] macOS: app menu, dock, keep running with no window, reopen on activate, `open-url`, Cmd shortcuts and trackpad swipe, camera/mic OS permission check, `use-mock-keychain`. **M–L** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [~] Signals (SIGINT/SIGTERM/SIGHUP) save and quit. **S** — written; untested (no macOS/Linux build here)

## 4. Shipping (phase E5)

- [x] **Installer: grant `ALL APPLICATION PACKAGES` read access to the install folder** (as Chrome's installer does), so the sandbox's AppContainer utility can start. **S** — done: setup grants it (icacls) after unpacking; unit-tested

- [x] **Code-sign** the installer and the app (SmartScreen warns on an unsigned installer today). **S** once a certificate exists — ready: package.ps1 signs when a certificate is configured (NORTHSTAR_SIGN_*); still needs a real certificate
- [x] **Installer progress window** (it asks, unpacks silently, then starts the browser). **S–M** — done: progress, "Launch" and "Desktop shortcut" options; the uninstaller uses it too
- [x] **The updater swapping CEF's runtime files** when a release moves to a new CEF version (today it swaps only the exe and `resources/`). **M** — done: every file the package carries is swapped, file by file, with roll-back
- [~] **macOS `.app` / `.dmg`** and **Linux tree / AppImage**, plus the updater's assets per OS. **L** — written behind cfg(target_os), never compiled or run (no Mac or Linux toolchain here)
- [x] `archive.json` from the CEF distribution is copied into the package; drop it. **S** — done

## 5. Quality and testing

- [x] **Flaky smoke checks under load** (seen when several builds ran at once): reader view, "released drag keeps the width", crash-page checks, "popup sized to its page". Each passes alone; harden the waits. **M** — done: condition waits; 220/220 twice under heavy load
- [x] **Real-input tests**: drags (divider, sidebar, tabs between windows) and focus between chrome and pages are only tested through their IPC entry points. A real-cursor harness (Win32 `SendInput`) would cover them. **M** — done: NORTHSTAR_SMOKE_REAL_INPUT=1 / only (opt-in, moves the real mouse)
- [x] **Typing in the address bar after clicking a page** — done: a press on the toolbar takes the keyboard back from a page window before it is delivered, and the toolbar's own clicks no longer echo back as page clicks (which blurred the address bar it had just focused). The real-input steps pass 5/5.
- [x] **This machine's GPU process crashes** at startup (Chromium falls back to software rendering); check on other hardware. **S** — not reproducible with the new bootstrap exe; the shell sets no GPU flags
- [x] **Dead code warnings** in ns-app (`emit_chromes`, `clear_browsing_data`, `since_for_range`, `BrowserWindow::id`, `key`, `successor`, `sheet_shown`, `LoadStarted`'s URL): remove or use. **S** — done
- [x] **Smoke screenshots of the chrome** can show a stale or blank chrome when the window was covered (Chromium stops painting occluded windows); the on-screen capture should wait for a fresh frame. **S** — done: occlusion tracking off in smoke runs, and shots wait for a fresh frame
- [x] **A crash at exit, now and then** — fixed: closing a window took the tab pages still in it down with their browsers alive (the shell drops a window before its tabs), which failed a Chromium check in about half the runs. A window is now hidden at once, its views destroyed first, and it closes once their browsers have (3 s at most); 6 of 6 runs clean, from 3 of 6 crashing. Smoke runs print any fault after the run, with the windows going (crashwatch.rs).
- [x] **A sign-in prompt for sites that ask for a username and password** (HTTP Basic/Digest: routers, intranets). Electron had none either; a full browser needs one. The engine's `auth_credentials` handler (which would show it) is never called for these browsers — cause not found; CEF's request-handler wiring is otherwise used. A fallback would be DevTools' Fetch.authRequired, which pauses every response. The card itself can reuse the page-dialog overlay (assets/js-dialog.html) with two fields. **M** — done: Northstar's card (dialogs.rs, js-dialog.html "signin"); CEF only asks GetAuthCredentials with --disable-chrome-login-prompt, now set; saved logins offered (not in private tabs)
- [x] **Off-screen mode: a site asking for a sign-in** brings up Chromium's own "Sign in" window, and closing that tab crashes the browser (an access violation as the window goes). The engine's `auth_credentials` handler, which cancels sign-ins, is not called (in either mode; the default mode shows nothing on its own). Smoke step 780 skips it in off-screen mode. **M** — fixed by the same switch: no Chromium window, no crash; smoke 781 runs in both modes
- [~] **Off-screen mode: the per-tab extension badge** check (step 602) failed once in a full NORTHSTAR_OSR=1 run and passed on rerun; the tab-id offset the live toolbar relies on may shift. **S–M** — the check now prints the hidden view's raw report, with the tab id it tried when a read misses, for the next failure. — did not reproduce in seven further off-screen runs; the check prints the live report and the ids tried if it does
- [x] Remove the leftover worktrees under `Ink-rust-wt/` once nothing more is merged from them. **S** — done (only the off-screen rendering experiment's remains while it runs)

- [x] **Northstar branding everywhere a page reaches the engine** — done: web notifications are Windows toasts under Northstar's name (not Chromium's card); alert / confirm / prompt and "Leave site?" are Northstar's card (they were dropped, or Chromium's window — which crashed when its tab closed); DevTools opens in Northstar's own window and icon; engine about: pages are searched for. Smoke 760–819 check that nothing a page brings up opens a window of the engine's own. Left: notifications made inside workers still reach Chromium's card; the first real toast is untested (tests may not show one).

## 6. Possible improvements (beyond the Electron build)

- [x] **Smooth (anti-aliased) page corners and see-through surfaces**: render pages off-screen (CEF shared-texture OSR) and composite them in the shell — also enables real transparency (glance backdrop over the live page, panel shadows, split furniture that overlaps pages). Large: input, IME, accessibility and drag-and-drop must be forwarded by hand. **L** — opt-in (NORTHSTAR_OSR=1): DirectComposition with a rounded clip; mouse, keyboard, basic IME, cursors, tooltips and <select> forwarded; missing: screen readers, drags to other apps, touch/pen, IME reconversion; GPU shared textures untested (NORTHSTAR_OSR_SHARED=1) — the default since 2026-11-27: screen readers (MSAA bridge, osr_a11y.rs), OLE drag and drop, touch and pen, IME clauses and reconversion; gaps: no heading roles or text ranges for screen readers, reconversion only of a selection, shared GPU textures off — screen readers now get a native UI Automation provider there: headings, landmarks, text ranges, live regions, actions (osr_uia.rs); a real drag out of a page checked with the real mouse (real-input steps 548–552)
- [x] **Animated panels**: popups are real windows now, so they could fade/slide with DWM transitions instead of appearing instantly (overlays run with reduced motion today). **S–M** — done: a 120 ms fade-in, off when Windows animations are off
- [x] **Installer**: optional desktop shortcut, a "launch now" checkbox, choose per-user vs all users. **S** — done: desktop shortcut, launch, and per-user or all users (elevated only when chosen)
- [x] **Delta updates**: ship only changed files instead of the full ~186 MB package. **M** — done: a per-file manifest; only changed files download (needs dist/files/* uploaded with each release)
- [x] **Startup time**: measure cold start and first paint; preload the new-tab page. **M** — measured: ~110 ms to engine ready, ~280 ms chrome loaded; nothing worth deferring (see ROADMAP)
- [x] **Memory**: tab sleep closes the browser; measure and tune the thresholds for this engine. **S–M** — measured: ~75 MB per tab; idle tabs sleep after 5 min under memory pressure
- [x] **Extension popups as rounded, shadowed popup windows** like the other panels (they already are popup windows; check sizing past the window edge). **S** — done: kept under their button, full height to the screen's work area
- [x] **Accessibility pass** on the native windows (screen-reader names for popup windows and page windows). **M** — done: page and panel windows are named for screen readers (English names; untested with a real reader)
