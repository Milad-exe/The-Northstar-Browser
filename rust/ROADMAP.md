# Northstar native — roadmap

A Rust rebuild of the Northstar main process.

> **Engine: CEF.** Northstar is cross-platform and does not use a system
> WebView: the shell runs on the Chromium Embedded Framework through
> `ns-engine` (it ran on WebView2 through `wry` until E3). See
> [Engine: CEF](#engine-cef) for the decision, what was proven, and what is
> left (per-OS services, packaging, rounded corners). Everything above
> the engine layer (the pure crates, `renderer/`, the preloads, the feature
> logic) carried over.

## Engine: CEF

**Why CEF.** It is Chromium — the engine Electron ships — embedded as a
library on Windows, macOS and Linux (x64 and ARM64), so sites, codecs and
DevTools behave as in the Electron build. The Rust bindings (`cef` 156, CEF
156, tracking upstream monthly) expose CEF's Views framework, custom schemes,
per-profile request contexts, request filtering, downloads, permissions and
the DevTools protocol, and ship a bundler for the macOS helper app. Servo,
the pure-Rust alternative, published its first crates.io release in April
2026 and is not yet a daily-driver engine.

**The spike** (`crates/ns-cef-spike`, `powershell -File cef-dev.ps1 -Run`)
passes on Windows:
- one frameless Views window; the chrome page is its main BrowserView;
- a tab BrowserView (a real web page) and a panel BrowserView as positioned
  overlays, stacked in creation order — Electron's `WebContentsView` model;
- internal pages on a real custom scheme, `northstar://` (standard, secure),
  served from Rust — an extension's `<all_urls>` cannot match it and a web
  page cannot navigate to it, which retires the `http://northstar.localhost`
  origin and the guards it needed;
- the bridge injected by the render-process handler in `on_context_created`,
  before any page script, internal pages only;
- IPC on the same scheme: `fetch` (invoke) and a synchronous XHR (sendSync)
  answered in the browser process — `bridge.js` and the preloads keep their
  transport.

**Constraints it found:**
1. **Several browsers in one window need Alloy-style browsers.** A
   Chrome-style browser cannot share a window with any other browser — as an
   overlay, a panel child, or beside Alloy views, in a Chrome- or Alloy-style
   window (all six combinations tried). So every view is Alloy style.
   **Extensions still run**: a Chrome extension loaded with `--load-extension`
   ran its `<all_urls>` content script in an Alloy tab (title stamped
   `EXT Example Domain`) and did not touch the `northstar://` pages. CEF has
   no runtime install API, so the registry (signed-package checks, store
   downloads) carries over and installs and switches apply on the next
   launch (a removal goes at once: `chrome.management.uninstallSelf`). Toolbar
   buttons and popups have our own host: the chrome's button opens the
   extension's `chrome-extension://…/popup.html` in a popup window.
2. **Windowed browsers cannot be transparent** (only off-screen rendering
   can): a transparent background paints opaque. So each panel is **cut to
   its card**: the overlay's browser sits, at its full size, in a holder
   panel that is only as big as the card (a box layout with negative insets
   offsets it), so the page lays out exactly as it would full-window while
   only the card shows and only the card takes presses. Each panel page
   reports its card's box (`bridge::card_script`, selectors in
   `overlays::card_selector`), and panels emulate reduced motion so a card
   never slides past its box. A press outside a panel reaches the window
   beneath; the panel's own blur handling dismisses it. The glance backdrop
   shows a dimmed snapshot of the tab (`Page.captureScreenshot`). Corners
   stay square — views have no radius (cards are squared to match).

   **Rounding.** CEF's views API has no corner radius, and a view is not a
   native window, so no OS clip applies to it. A *popup window* is: a
   frameless CEF window whose delegate returns the browser window as its
   parent with `is_menu` set is a real top-level native window (how Chrome
   draws its own menus and bubbles). So every overlay is one
   (`ns-engine/src/popup.rs`): on Windows 11
   `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND` gives it rounded corners,
   the system shadow and a hairline edge, and it may reach past the browser
   window's edge like Chrome's. Popups follow their window when it moves.
   Those that take typing (menus, prompts, panels, extension popups) are
   activatable and take the keyboard when focused — focus moving into one
   is not the window losing focus; the omnibox dropdown, hover card, mini
   player and glance buttons never take it (`overlays::never_takes_keyboard`).
   `cargo run -p ns-engine --example rounded` shows the bare mechanism.
   macOS (an `NSWindow` content layer's corner radius with a clear window
   background) and Linux (a compositing window manager) are E4.

   **The page card** is clipped for real. On Windows every page view (a
   tab, a split pane, the glance card and backdrop) is a browser made as a
   *native child window* of the browser window (`WindowInfo::set_as_child`,
   `ns-engine/src/native.rs`) instead of a Views view, and its window gets a
   rounded region (`SetWindowRgn`): Windows cuts the corners, and what shows
   there is the chrome itself — no colour is guessed or painted over the
   page. A child window moves with its window for free, sits over the
   Views-drawn chrome and under the overlays' popup windows, and changes
   window with `SetParent` (tabs moving between windows keep their page).
   Chromium's input window for the chrome (`Chrome_RenderWidgetHostHWND`, a
   child covering the whole window) is kept at the bottom of the z-order
   each time a page window is placed: above the page windows, it took real
   clicks meant for the page (found by the real-input smoke steps).
   It closes the way CEF asks for a windowed browser: `CloseBrowser`, then
   the window destroyed from `DoClose`. A page popup from such a page is a
   native top-level window CEF makes (framed, sized and placed as the page
   asked, titled with its origin). The shell sets each view's radius on
   every layout (`surface::round` → `set_corner_radius`; split panes each
   rounded, the top strip and HTML fullscreen square, as `Tabs._pageRadius`).
   Limit: a region is a pixel mask, so the arc is not anti-aliased (a
   stepped edge, about a pixel, at the card's 10px radius). Anti-aliased
   page corners would need off-screen rendering composited by the shell.
   `cargo run -p ns-engine --example clip` shows the bare mechanism. macOS
   would round an `NSView` child's layer (`cornerRadius`, anti-aliased) and
   Linux an X11 child with a shape mask — E4; there, page views are still
   Views views with square corners.

   **Off-screen pages (opt-in: `NORTHSTAR_OSR=1`, or `Config::osr`;
   Windows).** `ns-engine/src/osr.rs` makes each page view a *windowless*
   CEF browser instead, composited by the engine: every frame (a BGRA
   buffer; a D3D11 shared texture with `NORTHSTAR_OSR_SHARED=1`) is copied
   into a DirectComposition surface on a **topmost** target of the browser
   window, and an `IDCompositionRectangleClip` with corner radii (soft
   border mode) rounds it — anti-aliased, the chrome itself showing through
   the arc's part-transparent pixels (smoke step 721 counts them on screen).
   One target per browser window; page visuals sit at their bounds and are
   stacked as the shell stacks the pages' windows (`restack`). Each page
   keeps a child window, which draws nothing (no redirection surface) and
   only takes input: its region keeps to the pixels the rounded page covers
   fully, so the parent paints the chrome under every part-transparent arc
   pixel (a child window's own DirectComposition target showed undrawn black
   there — the parent clips its children out). The input window forwards the
   mouse (moves, leave, buttons with the system's click counting, capture,
   wheel and tilt, Shift+wheel sideways), the keyboard (raw key down / up /
   char with Chromium's modifier flags; Alt+F4 still closes the window),
   focus (a press or the shell's focus call takes it; the chrome takes it
   back as for a native page, `native::pressed`), touch and pen
   (`osr_touch.rs`: `WM_POINTER*` → `SendTouchEvent` with the contact's
   size, angle and pressure, a pen as `PEN` or `ERASER`; Chromium's gesture
   detector makes taps, scrolling and pinch zoom of them; handling the
   messages keeps Windows from also making mouse messages, while a hovering
   pen is left to Windows' mouse; CEF's touch event has no tilt), the IME
   (`osr_ime.rs`, after Chromium's `ime_input.cc`: one underline per clause
   from `GCS_COMPCLAUSE`, the clause being converted thick from
   `GCS_COMPATTR`, the IME's cursor, commit, cancel; the candidate window
   at the cursor's character as a candidate position and an exclusion box,
   with a system caret there for IMEs that follow it; `IMR_RECONVERTSTRING`
   reconverts the page's selection and `IMR_QUERYCHARPOSITION` answers from
   the composition's character boxes), and shows the page's cursor
   (`on_cursor_change`), its tooltips (a Win32 tooltip control) and its
   `<select>` popups (`on_popup_show` / `on_popup_size` and `PET_POPUP`
   paints, a second visual kept inside the view). Our context menu works
   unchanged (the page's menu handler). **Drag and drop with other windows**
   (`osr_drag.rs`, after cefclient's `osr_dragdrop_win.cc`): each input
   window is an OLE drop target, so files, text, links and HTML dragged from
   Explorer or another program become a `CefDragData` for the page
   (`DragTargetDragEnter/Over/Leave/Drop`, the page's answer —
   `UpdateDragCursor` — given back as the drop effect, and the shell's drag
   image shown over the page); a drag the page starts (`StartDragging`) is a
   system drag (`DoDragDrop`) carrying its text, link, HTML and file paths
   in a shell data object with Chromium's drag image, droppable on other
   programs, other pages or the page itself, its end reported back
   (`DragSourceEndedAt`, `DragSourceSystemDragEnded`). A dragged image's
   file contents (`CefDragData::GetFileContents`) are not offered as a
   virtual file, so dropping an image on Explorer gives its link, not the
   file. With off-screen pages the
   **glance backdrop is see-through**: a transparent view whose dim layer
   lies over the live page, which keeps animating (no snapshot).
   Measured on the development machine (150 % scale): `cargo run -p ns-engine --example
   osr` (a 500×360 page with a spinning box) presents ~120 paints a second
   at ~230 µs each on the browser's UI thread, the browser process at
   5–9 % of one core; in the smoke run, a full-window card (≈1530×1140 px)
   averages ~750 µs to present a frame. Closing needs care CEF does not
   document: a closing windowless browser asks for its render handler and
   its parent window until after `on_before_close` (the input window is
   parked under the message-only window and kept until then; without it
   the process ends with a breakpoint), and a windowless browser closed
   from inside its own `on_after_created` is torn down on the spot (crash):
   it is closed from a posted task.
   **Screen readers** reach the page through its input window
   (`ns-engine/src/osr_a11y.rs`, after CEF's cefclient sample): the first
   `WM_GETOBJECT` for `OBJID_CLIENT` switches the browser's accessibility on
   (`SetAccessibilityState`, tree-only for a windowless browser), the
   `CefAccessibilityHandler` updates (Chromium's `AXTreeUpdate`s and
   location changes) are kept as a tree per page, and the window answers
   with MSAA `IAccessible` objects (UI Automation reads them through its
   MSAA proxy): roles, names, values (a link's is its URL), descriptions,
   states (focusable/focused, checked, expanded, read-only, disabled, …),
   on-screen boxes (Chromium's boxes are device pixels, offset by their
   container less its scroll), hit testing, navigation, the focus, iframes
   (a frame's tree hangs under its iframe), and the default action (a click
   at the node's centre). Ignored nodes give way to their children and a
   control's own content (a field's text, a button's label, text runs) is
   left out, as Chromium's platform trees do. Changes are announced with
   `NotifyWinEvent` (focus, name, value, state, reorder). The objects are
   free-threaded (a lock around the trees, never held while calling out).
   Smoke 850–855 read a fixture page with a UI Automation client.
   **A native UI Automation provider** serves the same tree
   (`ns-engine/src/osr_uia.rs`): `WM_GETOBJECT` with `UiaRootObjectId` gets
   a fragment root (`UiaReturnRawElementProvider`, the window's host
   provider underneath), `OBJID_CLIENT` still gets the MSAA objects for
   MSAA-only clients. Elements carry UIA control types, names,
   `AutomationId` (the element's id), help text, keyboard focusability and
   focus, enabled/off-screen/password/required, boxes in device pixels,
   `HeadingLevel` (a heading is a Text element at its level), landmarks
   (`LandmarkType`: main, navigation, search, form; banner, content
   information, complementary and region as custom ones with
   `LocalizedLandmarkType`), `LiveSetting`, position in set; patterns
   Invoke, Toggle, ExpandCollapse, Value (get and set), SelectionItem and
   Selection, Scroll and ScrollItem, LegacyIAccessible (MSAA's view of the
   node), and **Text** on the document and on plain fields
   (`ns-engine/src/osr_text.rs`): the text runs and field values in reading
   order with a line break between blocks (`isLineBreakingObject`), in
   UTF-16 units; ranges move and expand by character, word (letters and the
   spaces after them; punctuation alone), line (blocks, line breaks, and a
   wrap where the next inline text box starts lower), paragraph and
   document; `GetSelection` (the tree data's selection, or a field's
   `textSelStart/End`), `RangeFromPoint`, `RangeFromChild`,
   `GetVisibleRanges`, `FindText`, `GetEnclosingElement`, bounding
   rectangles from the inline text boxes' character offsets, `Select` and
   `ScrollIntoView`. Events: focus, property changes (name, value, toggle,
   expand/collapse, selected), `LiveRegionChanged` (a change under an
   `aria-live` root), `Text_TextSelectionChanged`, `AsyncContentLoaded`
   (load complete) and structure changes. **Actions** (osr_act.rs): CEF 156
   has no call to run an accessibility action (`CefAccessibilityHandler` only
   reports), so they go through DevTools — `Accessibility.getFullAXTree`
   carries the same node ids as CEF's tree with each node's DOM node, which
   `DOM.resolveNode` turns into a script object, and the action runs as a
   function on it: focus, click (an `<option>` is chosen), scroll into view,
   scroll by steps or to a percentage, select text, and set a value by
   editing it as typing would (select all, then the `insertText` editing
   command, so the page sees `input` events; the value setter if the field
   refuses). MSAA's `accSelect` and `put_accValue` use the same actions.
   Where the script cannot run (a node inside a frame: DevTools' tree is
   the main frame's) a click at the node's centre stands in, and setting a
   value clicks, sends Ctrl+A and commits the text as an input method
   would. **CEF reports a selection's focus offset as its anchor's**
   (the tree data of a backward selection 11→6 arrives as 11/11), so a
   selection reads collapsed; when one moves, the page is asked where its
   focus is (`getSelection().focusOffset`, its `focusNode` through
   `Accessibility.getPartialAXTree`) and that is used while CEF's report
   stays the same. Smoke 950–955 (off-screen only; windowed pages are
   Chromium's own UIA) check with a UIA client: a level 2 heading, a
   navigation landmark, reading a paragraph and moving by word, Toggle and
   SetValue (checked in the page), the selection range following a
   selection made in the page, and LiveRegionChanged and
   TextSelectionChanged heard by event handlers. Not done: text attributes
   (`GetAttributeValue` answers "not supported"; fonts, colours and styles
   are in the tree but not mapped), embedded objects in ranges
   (`GetChildren` is empty), DOM offsets in collapsed whitespace can differ
   from the tree's when a range is selected, right-to-left text boxes are
   measured left to right, frames' selections are read from CEF's report
   only, and no real screen reader (NVDA, Narrator) was run.
   **Not done in this mode:** IME reconversion of the text around a bare caret (CEF
   tells a windowless browser's handler only the selected text,
   `CefRenderHandler::OnTextSelectionChanged`, and Chromium reports it only
   for selections the user makes, not a script's). **Shared textures are off by default**: this
   machine's GPU process does not start, and when shared textures are asked
   for, Chromium's fallback to software drawing is fatal ("GPU process isn't
   usable. Goodbye") where the BGRA path simply draws in software — so that
   path (`on_accelerated_paint`, `OpenSharedResource1` + copy) is written
   but untested. **Split furniture is see-through too**
   (`overlays::see_through`): the divider and pane handles and the drop
   sheet become transparent page-layer views over the panes (stacked above
   them, `overlays::stack_rank`) instead of cut-to-the-card popup windows,
   as in the Electron build — a 14px grip centred on the gap, each handle's
   whole 108×26 strip (pill and reposition pad drawn over the page), and the
   sheet's wash and lit edge over the live panes, rounded to the card (no
   snapshot). Panels stay popup windows in both modes; over off-screen pages
   their OS shadow and rounding fall on the page as on the chrome (checked on
   screen, smoke step 906), so nothing there needed changing.

   **Which mode runs.** `features/process.rs` holds the one default
   (`OFFSCREEN_PAGES_DEFAULT`, **off-screen since 2026-11-27**); the `offscreenPages`
   setting (true / false / null for the default; no UI yet, set through
   `settings-set`) overrides it and is read once at launch, and the
   `NORTHSTAR_OSR` environment variable overrides both either way (`1`
   off-screen, `0` windowed; `ns-engine osr::choose`). **When to flip the
   default to off-screen:** (a) screen readers see off-screen pages (CEF's
   accessibility tree bridged to UI Automation, checked with Narrator and
   NVDA), (b) drag and drop to and from other windows works (OLE
   `DoDragDrop` / `IDropTarget`: links and text out, files in, tabs between
   windows), (c) the full smoke passes in both modes and frame presentation
   stays cheap on a full-window card (≲1 ms a frame, as measured above), and
   (d) the shared-texture path is either tested on a machine whose GPU
   process starts or left off (the BGRA path is the fallback either way).
   Then set `OFFSCREEN_PAGES_DEFAULT = true`; `NORTHSTAR_OSR=0` and the
   setting keep the windowed mode reachable. **Flipped on 2026-11-27**
   (decided: smooth corners and see-through surfaces are what the windowed
   mode can't give): (a) is met by the MSAA bridge and the native
   UI Automation provider (headings, landmarks, text ranges, live regions;
   not yet tried with Narrator or NVDA), (b) by OLE drag and drop (a real drag *out* to
   another app not yet run by hand), (c) both full smokes pass, (d) shared
   textures stay off. The smoke run covers the windowed mode with
   `NORTHSTAR_OSR=0`.

   **The windowed mode stays as it is** — looked into, nothing legitimate
   makes it see-through or smooth: a window region (`SetWindowRgn`) is a
   pixel mask; `DWMWA_WINDOW_CORNER_PREFERENCE` rounds only top-level
   windows, not a child; a layered child window (`WS_EX_LAYERED`, Windows 8+)
   gets per-pixel alpha only from `UpdateLayeredWindow` with a bitmap of its
   own, but a windowed Chromium browser presents through its own GPU swap
   chain, so feeding one means reading its frames back — off-screen
   rendering by another name; hosting a child window's content in a
   DirectComposition visual (`CreateSurfaceFromHwnd`-style redirection) is
   not public API; and painting the arcs over the page in the chrome's
   colour is fake rounding (rejected). A constant-alpha layered *popup*
   (`SetLayeredWindowAttributes`) could dim a live page for the glance
   backdrop, but popups sit above every page window, the glance card
   included, and the split grip and drop sheet need per-pixel alpha. So the
   glance backdrop stays a snapshot and the split furniture opaque there;
   off-screen pages are the way to both.
3. **Build and ship:** CEF is ~600 MB unpacked (downloaded once by the
   `cef-dll-sys` build script; `CEF_PATH` keeps it outside `target/`), its
   wrapper builds with CMake + Ninja, the runtime files sit next to the
   binary, and macOS needs the helper app bundle (`bundle-cef-app`).

**Migration plan:**

| | Phase | Work |
|---|---|---|
| E0 | Spike | done — the hard parts proven on Windows |
| E1 | Engine layer | **done** (`crates/ns-engine`; `cargo run -p ns-engine --example chrome` boots the real chrome page with the real bridge and preload) — an `ns-engine` interface the shell codes against: create a view (role, URL, profile, preload), bounds / visibility / stacking, navigation (load, back/forward, reload, stop), script evaluation, the DevTools protocol, and the events the shell consumes (title, URL, loading, favicon, audio, fullscreen, new window, download, permission, context menu, keys, find) |
| E2 | CEF backend | **done** — Views windows (frameless, native drag regions, minimum size, icon), the chrome / page-layer / overlay placements, `northstar://` (display-isolated) pages, IPC on its own `nsipc://` scheme with parked replies (cancel-safe), trust by the requesting frame's URL or, for a page the browser has not yet seen commit, a per-view key the renderer gives only to an internal document's main world; bridge + preload injection into the page's own world (never an extension's isolated world), per-profile and private request contexts (views wait for a new profile's context to initialize), commands and DevTools calls queued until a view's browser exists, downloads, permission prompts, context menus (our overlay; edit commands run on the frame), find, the request filter (`on_before_resource_load` → ns-shield), navigation filters, crash events, certificate errors (held for the shell), a hung-page watchdog, a cross-thread wake for the shell, extensions loaded at startup (every installed one, switched on and off at run time by our helper extension) with every other one switched off. Views close by leaving the hierarchy (never `CloseBrowser`, which closes the containing widget — for a tab, the shared page layer); quitting waits for every browser to close. `cargo run -p ns-engine --example layers` checks the view layers under churn |
| E3 | Shell port | **done** — `ns-app` runs on `ns-engine`; wry, tao and WebView2 are gone. `view.rs` is the boundary (the `WebView` / `Window` handles the shell holds, and the translation of engine events into the shell's own events); feature areas are unchanged above it. The smoke run passes on CEF (102 checks); `cef-dev.ps1 -Test -Smoke` builds, unit-tests and runs it |
| E4 | OS services | **written, untested** (2026-11-27; no Mac or Linux machine): every Windows-only piece has a per-OS path behind `cfg(target_os)` — see Known gaps, "macOS and Linux code". The Windows build is unchanged (`cargo check`/smoke green); nothing was compiled for macOS or Linux (only the Windows Rust target is installed here) |
| E5 | Packaging | Windows **done**: `package.ps1` builds the portable folder, the updater's zip (+ SHA-256) and `Northstar-Setup-x64.exe` (`crates/ns-setup`: the zip appended to a small setup program; per-user install into `%LOCALAPPDATA%\Programs\Northstar` with no administrator prompt by default — or, when "Install for all users of this computer" is ticked on the first page (`--all-users`), into Program Files with the Start menu shortcut, the registration and the Apps & features entry machine-wide (HKLM; the entry's uninstall command carries `--all-users`, and an `uninstall.exe` in Program Files knows it anyway): only then does setup relaunch itself elevated (`ShellExecuteEx` `runas`, so Windows asks), the elevated copy installs silently while the window shows progress, and a refused prompt returns to the choice; the desktop shortcut and "Launch" stay with the unelevated window (the user's own desktop, the browser never started elevated), and an elevated uninstall leaves the user's browsing data and desktop shortcut to the window too. The browser cannot write Program Files, so the updater there offers the release page (its installer) instead of swapping files. Tests use `--reg-root` (always under HKCU, never elevated) and temporary folders; the elevated path itself was not run here (it would install machine-wide). Either way: a Start menu shortcut, an Apps & features entry with `uninstall.exe`, and the browser's registration — ProgID, `StartMenuInternet` capabilities and `RegisteredApplications` — so Windows offers it as a default browser; `--silent`; the uninstaller keeps the profile unless asked). Setup runs in one small native window (`ns-setup/src/ui.rs`, plain Win32 with the app icon and a manifest — `asInvoker`, so Windows' installer detection never asks for administrator rights, themed controls, DPI-aware): it asks, shows a progress bar while unpacking (the package is read in place from the installer, not loaded into memory), then offers "Launch Northstar" (on) and "Create a desktop shortcut" (off) with Finish; the uninstaller asks (with "Also delete browsing data", off) and reports in the same window, and removes the desktop shortcut too. `--silent` shows nothing (`--desktop-shortcut` adds one). Run as `uninstall.exe` it removes the folder it sits in. `northstar.exe` and the setup program carry the app icon as a resource (written by `crates/ns-setup/winres.rs`, no resource compiler needed). The updater (`features/update.rs` `apply`) swaps every file the package carries — the exe, the engine's DLLs, paks and `locales/`, `resources/` — file by file: each namesake is renamed to `*.old` (Windows allows that for a running exe, a loaded DLL and the engine's open paks, but not for a folder with an open file inside, so `locales/` cannot move whole), any failure puts everything back, files the package does not carry (`uninstall.exe`) stay, and the next start deletes the `*.old` leftovers; a unit test does it under a loaded DLL and an open pak. Delta updates: `package.ps1` also writes `Northstar-native-win-x64.files.json` (+ `.sha256`) — every file of the package with its SHA-256 and size — and `dist/files/`, each file named by its hash (content-addressed, so identical files dedupe and an unchanged file keeps its asset name across releases), to upload as release assets (or host elsewhere, `NORTHSTAR_FILES_BASE` → the manifest's `base`). When a release has them, the updater checks the manifest against its hash, hashes the installed files, downloads only those that differ (each checked against the manifest's hash and size) and stages just them — the file-by-file swap leaves the rest alone. A release without the manifest, a changed file with no asset, or any failure on the way falls back to the whole zip, still checked against its `.sha256` (smoke steps 685–686: two of three files come down, the zip is never fetched). An install the browser cannot write (all users, Program Files) is offered the release page instead. Code signing is optional and off until a certificate exists (SmartScreen warns on an unsigned installer): `package.ps1` signs with signtool when `NORTHSTAR_SIGN_CERT` (a .pfx, with `NORTHSTAR_SIGN_PASSWORD`) or `NORTHSTAR_SIGN_THUMBPRINT` (the certificate store) is set (`NORTHSTAR_SIGN_TIMESTAMP` names the timestamp server, default DigiCert, `none` to skip; `NORTHSTAR_SIGNTOOL` the tool, else PATH or the Windows SDK) and prints that it is not signing otherwise. `northstar.exe` is signed before it is zipped, the setup program on its own, and the installer last, over the appended package: a signature covers every byte before its table at the end of the file, so the installer reads its footer from where that table starts, and the setup program's own signature pointer is cleared in the bundle and restored when it is written out, so `uninstall.exe` keeps a valid signature (`ns-setup/src/payload.rs`; unit-tested with a simulated signature, and checked once with a throwaway self-signed certificate: every file verifies up to the untrusted root, a flipped package byte reports a hash mismatch). macOS and Linux: **written, never run** — `package-mac.sh` (`.app` with CEF's five helper apps, optional Developer ID signing with hardened runtime and CEF's entitlements, notarizing, VMP; the updater's zip via `ditto`; a `.dmg`) and `package-linux.sh` (the tree with `libcef.so` beside the exe, the updater's zip and delta layout as on Windows, an AppImage when `appimagetool` is installed) |

## What is rebuilt, what is reused

| Layer | Electron build | Native build |
|---|---|---|
| Process/windowing | `main.js`, `features/window-manager.js` | `ns-app` on `ns-engine` (CEF's message loop; one frameless Views window per browser window) |
| Page/overlay views | `WebContentsView` | CEF browser views: the chrome, tabs in the window's page layer, and overlays as rounded popup windows |
| Main-process logic (`features/`, `ipc/`) | JavaScript | Rust crates below |
| IPC | `ipcMain` / `ipcRenderer` | `nsipc` custom protocol: async `fetch` for send/invoke, synchronous XHR for `sendSync`, `evaluate_script` for host→page events |
| Preloads (`preload/*.js`) | Electron preload | **Reused unmodified**, run inside a wrapper that supplies a shim `require('electron')` (`ns-app/assets/bridge.js`) |
| Chrome UI + overlays (`renderer/`) | HTML/CSS/JS over `file://` | **Reused**, served from `northstar://app/` by the engine's scheme handler |

The chrome UI is web content in both builds; rewriting 25k lines of working,
themed HTML/CSS into a native toolkit would discard the product's look for no
user benefit. Everything that Electron's main process did is Rust.

## Crates

| Crate | Role | Depends on |
|---|---|---|
| `ns-core` | Pure logic: URL fix-up and safety checks, search engines, internal-page tokens (`northstar://`), per-tab navigation history tree, geometry constants and overlay placement, sidebar clamp, recently-closed | — |
| `ns-theme` | OKLCH theme derivation (port of `features/theme-derive.js`) + built-in themes | — |
| `ns-store` | On-disk state, format-compatible with the Electron build's userData: settings (DEFAULTS), spaces/profiles, history, bookmarks, favicons, session snapshot, passwords (DPAPI) | `ns-core` |
| `ns-shield` | Privacy: ad/tracker blocking (Brave `adblock` engine), HTTPS upgrade, tracking-parameter stripping | — |
| `ns-engine` | The engine: CEF behind a small interface — windows, views and their placements, page commands, IPC, downloads, permissions, menus, find, request and navigation filters, DevTools calls, and an event stream | `cef` |
| `ns-app` | The `northstar` binary: windows, tab/overlay views, IPC router, shortcuts, feature areas — on `ns-engine` | all of the above |
| `ns-setup` | The Windows installer (`northstar-setup.exe`): unpacks the appended package, shortcut, uninstall entry, browser registration | `zip`, `windows` |
| `ns-cef-spike` | The CEF spike: Views window, overlays, `northstar://` scheme, bridge injection, IPC round trips | `cef` |

## Milestones

| | Milestone | State |
|---|---|---|
| M0 | Bridge: asset + `nsipc` protocols, preload shim, origin trust | done |
| M1 | Shell: frameless window, chrome view, tab views on the mirrored geometry, tab lifecycle and page events | done |
| M2 | Model: Spaces with per-space profiles, folders, pinned, Essentials, session save/restore (lazy tabs), recently closed, tab sleep | done (`features/session`) |
| M3 | Omnibox & data: suggestions overlay, history, bookmarks (+ bar menus, prompt, folder dropdown), search engines, favicons | done (`features/library`) |
| M4 | Overlays & pages: app menu, context menus (chrome + page), downloads, find, site info, permissions, hover card, page actions; NTP / History / Bookmarks / Settings | done (`features/panels`, `features/looks`) |
| M4b | Safety prompts: save-password prompt from a submitted login form (+ autofill), hung-page prompt (Wait / Stop page), the crash page, the certificate interstitial with per-session exceptions | done (`features/safety`) |
| M5 | Theming: derivation, per-space themes, CSS on every surface, theme panel, colour scheme | done (`features/looks`) |
| M6 | Privacy: request filtering, HTTPS upgrade, param stripping, privacy headers, private windows | done (`netfilter.rs` + ns-shield) |
| M7 | Extras: split view (divider drag, pane moves, drop-to-split), tabs moving between windows, extension side panels, zoom, mute, DevTools, packaging; glance, reader view, picture-in-picture; focus mode + short-form blocker; mini media player; import from Chromium-family browsers and Firefox; self-update; compact mode's edge peek; the Alt menu bar, Save page as, spell check (languages, suggestions, dictionary), cosmetic ad hiding | done (`features/layout`, `features/reading`, `features/focus`, `features/mini`, `features/update`, `features/peek`, `features/tools`, `ns-store::browser_import`) |

## Known gaps (engine-bound)

- **Windowed pages (`offscreenPages: false` / `NORTHSTAR_OSR=0`) have clipped, not anti-aliased, page-card corners**: Windows clips each page's window to a rounded region, a pixel mask, so the arc's edge is stepped; the glance backdrop is a snapshot and the split furniture opaque. No legitimate way to do better with windowed pages exists (Engine: CEF item 2, "The windowed mode stays as it is"). Off-screen pages, the default since 2026-11-27, have none of this; their own gaps are in the same item (a thinner screen-reader tree, shared textures off).
- **Extension installs apply on the next launch; switches and removals at once**: the engine loads extensions at startup (`--load-extension`) and has no call that loads one at run time (`CefRequestContext`'s extension calls went with the Alloy runtime; `chrome://extensions`, whose `developerPrivate` API could, is not loadable in our views), so a notice says so after an install. Re-checked against CEF 156 (2026-11-24): `include/` has no extension call (the word appears only in comments, e.g. `cef_browser.h`'s tab-id note); DevTools' `Extensions.loadUnpacked` / `getExtensions` answer "Method not available." from a page's session (Chromium offers that domain only to a browser-wide session over `--remote-debugging-pipe` with `--enable-unsafe-extension-debugging`, which CEF's `SendDevToolsMessage` is not, and a shipped build refuses the debugging switches), and `Schema.getDomains` lists no `Extensions` domain. **Switching one on or off goes at once** through a helper extension of ours (`assets/helper-ext`, `features/extensions/helper.rs`; fixed id from the key in its manifest, `management` and `browsingData` permissions), written into the profile folder and loaded first at every start, in every profile, and in no list (not the registry, the toolbar, Settings or the store). Every installed extension is now loaded at startup, switched-off ones too (`--load-extension` and `--disable-extensions-except` name them all), and switched with `chrome.management.setEnabled` from a hidden page per profile on the helper's own `manifest.json` (as the live views), which reports over IPC (`extensions-helper`); the toolbar button goes or comes at once, the content scripts from the next page load. **A switched-off extension at startup**: the helper's worker applies the registry (`state.json`, rewritten on every change) on `runtime.onStartup` / `onInstalled`, and each profile's hidden page applies it again when the profile's first tab appears; Chromium also keeps the switch in the profile's prefs, so a profile normally starts with it already off. The window left: on a profile's first start with an extension that is off (or after the registry was changed outside the browser), it is loaded on before the helper turns it off, so its worker could start and a page loaded in that moment could get its content scripts. Measured (2026-11-27): a page reloading itself every 200 ms from launch never got a switched-off extension's content script, on a fresh profile or a second start, while a switched-on one's ran from the second load on. Without the helper (its folder could not be written) switched-off extensions are not loaded and switches wait for the next start, as before. **A removal goes at once**: the extension's own page (`features/extensions/live.rs`) runs `chrome.management.uninstallSelf`, which any extension may call; its scripts, workers and pages stop without a restart (and its stored data goes, as in Chrome). One switched off is removed from the next start (it is not running meanwhile). Smoke steps 975–982.
- **The extension toolbar** is native (`features/extensions/toolbar.rs`, `assets/browser-action.js` standing in for electron-chrome-extensions' `<browser-action-list>`): action buttons, pinning, the puzzle panel, and popups — the extension's own page, with its APIs, on the active tab's profile, in a popup window sized to its content (as tall as the screen allows below a short window), closed by a click away. **What an extension sets while it runs** (`chrome.action.setBadgeText` / `setBadgeBackgroundColor` / `setTitle` / `setPopup`, globally or per tab) is read back by a hidden view per extension with an action on its own `manifest.json` — an extension page with its APIs that runs none of its code — polling the getters every 1.5 s and reporting changes over IPC (`live.rs`). Per-tab values need the extension's tab ids: Chromium numbers tabs in the order it creates browsers, as the engine numbers its browsers, so they differ by a constant the hidden page reads from its own id (`chrome.tabs.getCurrent`, `ns_engine::browser_id`); `chrome.tabs.query` lists nothing here (no browser windows of Chrome's kind). Not possible: **icons set with `setIcon`** (the API has no getter; the button keeps the manifest icon). **`chrome.action.onClicked`** for an action without a popup is sent by the shell: Chromium dispatches it only from its own toolbar or the `_execute_action` shortcut in its own browser windows (`chrome.action.openPopup` fails with "Could not find an active browser window"), and CEF 156's headers have no extension calls at all (`include/` names extensions only in comments; the Alloy-era `CefExtension` and `CefRequestContext::LoadExtension` are gone). So the click goes over DevTools from the active tab's own session (`features/extensions/flows.rs`): `Target.getTargets` finds the extension's service worker in that tab's browser context (`ServiceWorker.startWorker` wakes it first when it is asleep), `Target.attachToTarget` (flattened; the engine's `devtools_session_method`) reaches it, `Runtime.queryObjects(Function.prototype)` lists its functions and the ones `chrome.action.onClicked.hasListener` owns are called with the tab — `chrome.tabs.get` of the tab's extension id (the live view's offset), else a tab-like object of the shell's. The listener runs without a user gesture, so for its duration (the listeners, then until 150 ms pass with no new call, at most a second) `chrome.sidePanel.open` and `chrome.action.openPopup` are replaced in the worker, in the same `Runtime.callFunctionOn`, by stand-ins that record the call (with the panel page from `sidePanel.getOptions` and the popup from `action.getPopup` for the tab) and return a promise (or call the callback); the shell then opens Northstar's side panel or the action's popup under the button and resolves each call (or rejects it with Chrome's wording, e.g. "Extension does not have a popup on the active tab."). Not possible: **`activeTab`** — Chromium grants it only from its own toolbar, context menu or `_execute_action` shortcut (`ActiveTabPermissionGranter`), and CEF 156 and DevTools have no call that does, so a listener that scripts the page without host permission fails as from a timer; the tab it gets has no `url`/`title` without the `tabs` permission, as in Chrome. Smoke steps 926–929 (including a worker stopped first), 970–974 (`sidePanel.open` and, after an await, `openPopup` from the listener).
- **The extension store's own "Add" button** works: on `chromewebstore.google.com` a page script (`assets/page/webstore.js`, ported from electron-chrome-web-store's preload) answers `chrome.webstorePrivate` and `chrome.management` from the browser (`features/extensions/store.rs`) — the engine's own `webstorePrivate` would need Chrome's install prompt and windows. Add asks first (naming what the extension may do), then installs through Settings' store download, applying at the next start; only a tab showing the store may use those channels; the store's buttons say Northstar.
- **DevTools-panel extensions** work in the engine's own DevTools window, which loads their `devtools_page` and shows their panels; the Electron build's stand-in (a panel in the side column, `devtools-panel-open`) is not needed and answers so, and `ext:devtools.tabIdSync` (asked only by that build's extension polyfill) answers -1.
- **`chrome.identity.launchWebAuthFlow`** is the engine's own and returns the `https://<id>.chromiumapp.org/…` address a flow ends on — silent flows and providers that redirect back by themselves work as they are. A sign-in page that needs the user is loaded by the engine in a page of its own, which Chromium would then show in a browser window of its own kind; CEF has none, so the shell shows it (`features/extensions/flows.rs`), the Electron way (`features/ext-identity.js`) but from outside the extension, since extensions call this from their service worker, where no script of ours runs: while an installed extension has the `identity` permission, the DevTools targets are listed each second through a window's chrome view; a web page target that is no view's and no page popup's, has no opener, is no prerender and is still there a second later is a waiting flow. Its address opens in a tab after the active one, on the profile of the tabs that share its browser context. When that tab heads for the extension's chromiumapp.org address, the navigation is cancelled, the tab closes, and the engine's own page is sent there (`Target.attachToTarget`, `Page.navigate`): the engine's flow resolves the extension's call with the address, exactly as Chrome's would. Closing the tab closes the engine's page (`Target.closeTarget`), which fails the call ("The user did not approve access."); a flow that ends by itself closes its tab; closing the last window (or the smoke run's end) closes the pages still waiting first, through a view still alive — a flow's page left open held the engine's shutdown (seen: the process never exited). The tab's cookies are the profile's, not the separate partition Chromium gives the flow's own page; the provider sees one sign-in page open twice (the hidden one is never shown or used). Smoke steps 920–925, from a service worker against a local stand-in provider with an "Allow" button.
- **"Playing sound" comes from the page**: CEF's audio hook captures sound instead of playing it, so the pages report media elements and Web Audio contexts: the main frame through its bridge, every subframe — cross-origin players included — through the frame script, over `__ns:audible` (with an id of the frame's own; one of the two channels a subframe may use). The tab is audible while its main frame or any frame is; each new main document clears the frames' reports (`__ns:audible-reset`), as a frame's own report may not get out while it unloads. Smoke steps 647–649.
- **Clearing browsing data by time range**: the engine's own cache and storage clears take no range (`Network.clearBrowserCache`, `Storage.clearDataForOrigin`; re-checked 2026-11-24: `CefRequestContext::ClearHttpCache(callback)` has no range, `Network.clearBrowserCache` takes no parameters, `Storage.clearDataForOrigin(origin, storageTypes)` has no cache type). So a ranged cache clear goes through the helper extension's `chrome.browsingData.removeCache({since})` (`features/tools/clear.rs`, `extensions/helper.rs`), once per profile in use; the cache of a private window, of a profile whose helper page has not loaded yet, or after the helper's call failed goes whole (as Electron's always did). "All time" clears every cookie, the storage of every site in history and saved HTTP logins, as Electron did. A shorter range clears, as in Chrome, the cookies made in it (CEF's cookie visitor gives each cookie's creation time and may delete it: `ns_engine::delete_cookies_since`), plus the storage — not the cookies — of the sites visited in it. History honours the range. Smoke steps 654–657, and 983–987 (a fresh cache entry goes with "last hour", through the helper with the right `since`, not the fallback; an entry older than the range cannot be made in a test — the HTTP cache cannot back-date one — so keeping it is Chromium's remover's, unverified here).
- **Header edits** by the shield: CEF has no per-header remove, but `CefRequest::SetHeaderMap` replaces the whole map, so the engine rebuilds it without the removed headers (`page.rs` `edit_headers`). The referrer is outside that map in CEF (`GetHeaderByName("Referer")` is always empty): the shield now reads it with `GetReferrerURL` and trims it with `SetReferrer`, keeping the request's policy — before this the cross-site referrer trimming never ran. Smoke step 653.
- **GPU process**: the startup crash once seen on the development machine (Chromium falling back to software rendering) no longer happens: runs with a temporary profile start one hardware GPU process (`--gpu-recent-crash-count=0`, no SwiftShader) sandboxed, with `no-sandbox`, and even with the executable's manifest removed, on an NVIDIA RTX 4060 + AMD integrated machine. The shell sets no GPU switches of its own (only `disable-gpu` / `disable-gpu-compositing` when acceleration is off in Settings), so nothing in the flags caused it; The engine's examples (plain executables, not the bootstrap, unsandboxed) still log `ContextResult::kFatalFailure: Failed to create shared context for virtualization` from their GPU process, so the earlier crash most likely belonged to the shell's own pre-bootstrap executable; if it comes back in the browser, `NORTHSTAR_ENGINE_SWITCHES=enable-logging=stderr` shows the GPU process's exit.
- **Widevine works, without VMP**: CEF 156's runtime carries Chromium's component updater, which (with the root cache path the engine sets) fetches the Widevine CDM from Google into `<profile>/engine/WidevineCdm` about a minute after the first start; from then on `navigator.requestMediaKeySystemAccess('com.widevine.alpha', …)` resolves and `createMediaKeys()` succeeds (smoke step 684; skipped, not failed, on a machine that never fetched it, i.e. offline). Until the first fetch, Widevine content fails as on a fresh Chrome. The limit is Verified Media Path: services that insist on it (Netflix, with error M7121-1331; some others for HD) refuse playback, because CEF's standard distribution binaries carry no VMP signature (`*.sig` next to the exe and `libcef.dll`). castLabs' free EVS service signs only their own Electron for Content Security releases; a custom Chromium build such as CEF needs their commercial Widevine 3PL program or a Widevine licence from Google (castlabs/electron-releases wiki, "EVS"). Services that accept software-only (L3, no VMP) decryption play. **Signing for VMP** is an optional packaging step: `$env:NORTHSTAR_VMP='1'; powershell -File rust\package.ps1` runs castLabs' EVS tool (`python -m castlabs_evs.vmp sign`) on `northstar.exe`, `northstar.dll` and `libcef.dll` in `dist\Northstar` after code signing and before zipping, so the `.sig` files ship in the zip, the per-file update manifest and the installer. It needs `python -m pip install --upgrade castlabs-evs` and an EVS account signed in once on the machine (`python -m castlabs_evs.account signup`, or `… account reauth` when the sign-in has expired); the script stops with that instruction when the tool or the sign-in (`~\.config\evs\config.json`, or `EVS_CONFIG_FILE`) is missing. `NORTHSTAR_VMP_PERSISTENT=1` asks for persistent-licence signatures, `NORTHSTAR_VMP_PYTHON` picks the Python. Untested end to end: it was checked that the tool is installed here and that both refusals print (the real sign-in and signing were not run — they use the account holder's credentials), and whether EVS's terms cover a CEF build rather than castLabs' own Electron releases (above) is the account holder's to confirm; a signed build would then be checked against a VMP-requiring service.
- **macOS and Linux code** (written 2026-11-27, **untested**: no Mac, no Linux, no WSL here, and only the `x86_64-pc-windows-msvc` Rust target is installed, so none of it has been compiled; each piece is behind `cfg(target_os)` and the Windows build and smoke run are unchanged). Pure parts are unit-tested on Windows. Dependencies are target-only (`[target.'cfg(…)'.dependencies]`):
  - **Store key** (`ns-store/src/crypto.rs` `secure_store`): the login Keychain (macOS) / the Secret Service (Linux) through the `keyring` crate. `.key.enc` holds `ns-keyring:v1:<uuid>`, naming the item (service "Northstar Safe Storage"); a store that cannot be reached now (locked, no Secret Service) fails the open (`StoreUnavailable`) instead of setting the key aside, and Linux without a Secret Service keeps the key as a file. `NORTHSTAR_SECURE_STORE=off` (set by smoke runs off Windows) keeps it a file. Reading the Electron build's profile stays Windows-only (DPAPI).
  - **Browser import** (`ns-store/src/browser_import.rs`): each OS's Chrome / Edge / Brave / Vivaldi / Chromium / Opera folders (`chromium_table`: `~/Library/Application Support/…`; `~/.config/…` plus snap and Flatpak homes) and Firefox's (`firefox_bases`). **Safari** (macOS): `~/Library/Safari/Bookmarks.plist` (`plist` crate; the bar at the top, the menu and Reading List as folders) and `History.db` (last visit per page, Core Data time); macOS shows that folder only with Full Disk Access, otherwise Safari is not listed. The smoke run's stand-in machine keeps the Windows layout on every OS (its fixtures are). The tables, a Linux snap/Firefox layout and both Safari readers are unit-tested here.
  - **Real-cursor polls** (`ns-app/src/platform/pointer.rs`, used by the peek, sidebar/divider/tab drags and the library menus): Windows unchanged; macOS `CGEvent` location and `CGEventSourceButtonState`; Linux `XQueryPointer` (libX11 loaded at run time; under pure Wayland every call says none, so drags end at once). The window under the cursor off Windows is the last-focused one containing it.
  - **Rounded corners** (`ns-engine/src/corners.rs`): macOS overlays — the window's background cleared, its content view's layer rounded (8 pt) and the shadow redone; macOS pages — the browser's NSView layer rounded. Linux overlays — an XFixes shape (rows of rectangles, `rounded_rows`, unit-tested) following each resize; a compositor is needed for their shadow. **Linux pages stay square**: they are drawn inside their window by Views, with no X window of their own to shape (they would need the native-child path Windows uses).
  - **Smoke capture** (`ns-app/src/platform/capture_unix.rs`, in place of platform/capture.rs off Windows): `CGWindowListCreateImage` of the window (macOS asks for Screen Recording permission) / `XGetImage` (Linux: the window alone, no popups over it).
  - **macOS application** (`ns-engine/src/mac_app.rs`): the `NSApplication` subclass CEF requires (`CefAppProtocol`), made at run time before CEF initializes; Quit (menu, Cmd+Q, log-out) goes through the shell's orderly quit; the app keeps running with no window, and a Dock click reopens one; links and files opened with the app (`application:openURLs:`) open in tabs; the main menu (app, Edit with the standard responder actions so Cmd+C/V/X/A/Z work, Window); Cmd is the shortcut modifier (`ns_engine::shortcut_ctrl`, unit-tested; Ctrl stays for Ctrl+Tab); trackpad swipes between pages go back/forward; a site's camera or microphone request first asks macOS's own permission (`AVCaptureDevice`) and logs a denial; the smoke run uses `use-mock-keychain`. The framework loader runs in helper mode for the helper apps. Not done: Apple Events beyond open-URLs, the touch bar, a Dock menu.
  - **Entry point**: off Windows the shell is the `northstar-main` executable (ns-app is also an rlib); there is no bootstrap, so the engine starts **without Chromium's sandbox** there (`no_sandbox`) — the macOS sandbox needs the helpers built with CEF's `cef_sandbox` library, Linux needs `chrome-sandbox` setuid root (package-linux.sh says how). The profile is `~/Library/Application Support/Northstar Native` / `$XDG_CONFIG_HOME/northstar-native`.
  - **Updates**: the asset is named per OS (`Northstar-native-linux-x64.zip`, `Northstar-native-mac-<arm64|x64>.zip`). Linux swaps files as Windows does (Unix allows replacing a running program's files); **macOS only offers the release** (files patched inside a signed `.app` break its signature), until a whole-bundle swap exists.
- **Tabs moving between windows keep their live page**: the engine moves the tab's browser into the other window (`move_view`), so its page, scroll, form state and history carry over, as does its history tree. Internal pages, tabs not loaded yet, and a tab arriving in a space on another profile are rebuilt at their URL with their history tree instead. (The Electron build reloaded every moved tab.) The drag is followed from the real cursor (Windows-only for now, like the sidebar drag; E4).
- **Split and drop-sheet furniture is opaque with windowed pages**: the divider is exactly the gap between the panes (Electron's 14px grip would cover both pages' edges), each pane handle shows its pill and reposition pad as a small card, and the drop sheet shows a snapshot of the panes beneath it while a tab is dragged. With off-screen pages it is see-through as in Electron (Engine: CEF, item 2; smoke steps 900–905).
- **Side panels** show what the extension set with `chrome.sidePanel.setOptions` (globally or for the active tab, read back like the action's state), else its `side_panel.default_path`; a toolbar click opens the panel when it asked with `setPanelBehavior`, or (until it says) when it has a side panel and no action popup. `chrome.sidePanel.open` from the extension is not seen, except from its `chrome.action.onClicked` listener (below).
- **Spell check**: languages and on/off are profile preferences on every request context; the spelling service stays off. The engine cannot forget a dictionary word, so a removed word is gone after the next launch (each profile's `Custom Dictionary.txt` is rewritten from the stored list at startup).
- **Page scripts run in every frame**, as Electron's session preloads did: the cosmetic ad hiding, the JS-surface alignment (`chrome-spoof.js`) and, in private tabs, fingerprint hardening are a view's *frame script* (`ViewOpts::frame_script`, `bridge::frame_script`), which the renderer runs in the page's own world of every frame before its scripts, cross-origin iframes included (tabs, the glance, and page popups from them). Only the main frame gets the bridge; a subframe's `require('electron')` is a stand-in whose `invoke` can reach one channel, `cosmetic-filter-state` (answered for the frame's own host, as in Electron), and the shell refuses every other channel from a subframe (`view.rs` `FRAME_CHANNELS`; the engine never marks a subframe trusted). `webFrame.executeJavaScript` code is handed back to the engine and run as the frame's own, so the JS-surface alignment applies under a strict CSP. Not in subframes: the live ad-blocking switch (they pick it up on their next load) and a site's own cosmetic selectors from the filter lists (the generic list applies). Private-tab hardening injects an inline `<script>` (unchanged preload), so a page whose CSP forbids inline scripts runs unhardened, as in Electron.
- **Save page as** offers both of Chrome's types: "Web page, complete" (the default, as Electron's `HTMLComplete`: the HTML and a `<name>_files` folder) and "Web page, single file" (MHTML, `Page.captureSnapshot`); the chosen file's extension decides (the dialog does not report the type). "Complete" is built from DevTools: the main frame's stylesheets, images, fonts, scripts and media (`Page.getResourceTree` / `getResourceContent`) go into the folder, stylesheets' `url(…)`s point at the copies, and the live document is written as UTF-8 with its references to them rewritten (attributes, `srcset`, `<style>` and `style=`), other links made absolute, `<base>` and the browser's own ad-hiding sheet left out, and Chrome's "saved from url" mark. Frames keep their online address (Chrome saves each as a file of its own). Smoke steps 650–651.
- **Menu bar Edit commands** act on whichever of the window's chrome and tabs last took the keyboard focus (CEF `OnGotFocus`; menus and panels never count), the address bar included, as Electron's `lastEditTarget`; the active tab when none has.
- **Dropped**: `google-login` (an OAuth flow nothing in the UI calls; the provider refuses sign-in in embedded browsers) and `devtools-panel-open` (extension panels are in DevTools itself) answer as unavailable.
- **Preconnect** (`features/preconnect.rs`): CEF has no preconnect call (no `CefRequestContext` method, no DevTools one), so the shell puts a `<link rel=preconnect>` into a document that may know the origin and takes it out a second later: for a hovered link the hovering page itself (the hover came from it); for a highlighted omnibox suggestion the active tab only while it shows one of the browser's own pages (the new-tab page) — a web page there would see what is being typed, so typing over a web page warms nothing. Origins only, 60 per page and 120 per window as in Electron, and never from a private tab or window (Electron did preconnect hovered links on the private session). The connection is the page's network context's, not a bare session's as Electron's `session.preconnect`. Smoke steps 643–646.
- **Default browser** (`features/looks/default_browser.rs`): an installed build (its UI in `resources/` beside the exe, listed in `RegisteredApplications` by the installer) reads the user's choice from the `https` UserChoice ProgId; while it is not `NorthstarHTML`, `notices:pending` offers it once (dismissal remembered in `dismissedNotices`). "Make default" opens `ms-settings:defaultapps?registeredAppUser=Northstar` — Windows 10/11 do not let an app make itself the default. A source run never offers it; `NORTHSTAR_DEFAULT_BROWSER=<ProgId>` stands in for the choice in the smoke run (which then reports the page instead of opening it).
- **Certificate errors**: CEF asks (`on_certificate_error`) only for main-frame loads; a subresource or frame with a bad certificate is cancelled without asking, which is what Chrome does too (its SSL manager blocks a subresource's bad certificate unless the host was already allowed, and never shows an interstitial for one). The warning page shows wherever the page was: in a tab, or in the glance (its "Continue" loads the site there, with the exception kept for the tab's session); any other view cancels. Exceptions are the shell's (host + SHA-256 fingerprint, per session, private tabs kept apart); once one is accepted the engine also remembers the decision for that host until restart, so clearing exceptions in Settings takes full effect on the next launch. Smoke step 641.
- **Hung pages are found by the engine's own watchdog**, not CEF's `on_render_process_unresponsive`: Chromium never reports a hung renderer while a DevTools session is attached, and the engine attaches one to every view it evaluates in. Each visible page is pinged every second (`Runtime.evaluate`); as in Chromium's input-based monitor, a hang is input the page leaves unanswered for 15 s — a key it was sent (keyboard handler) or a click or wheel turn on its window (a `WH_MOUSE` hook on the UI thread, Windows) with no ping sent after it answered — so a page merely busy, that nobody is typing into, is never reported. "Wait" restarts that clock; "Stop page" crashes the renderer with `Page.crash`. Pages being inspected in DevTools are not watched. The smoke steps for it take about 60 s (a busy page with no input first, then one clicked).
- **Reading position** (`page:scroll`): kept per tab with the address it belongs to, saved in the session snapshot and restored once, a beat after a restored or woken tab's page loads. A tab whose page redirected on the way back is left at the top.
- **Web pages keep the engine's white ground**: the theme's page colour is the default background of app surfaces only; a web page is told the colour scheme (`prefers-color-scheme`) and nothing else, as in Chrome.
- **Page popups** (`ns-engine/src/webpopup.rs`): a `window.open` with a popup's features (Chromium's popup disposition) opens a framed window of the engine's own on the opener's request context, so `window.opener`, `postMessage` and `window.close()` work (OAuth and payment flows). Its title bar shows the origin and follows navigation, never the page's title; it takes the app icon, centres on the opener's window unless the page gave a position, and closes through the page's unload handlers. The shell never sees it: a link it opens comes from its opener's tab, a permission it asks for is refused (no prompt can anchor to it), and its visits (address, then the page's title) are recorded in history as the opener tab's would be (never from a private tab). The browser keys that make sense without tabs or a toolbar are the engine's own there (`webpopup::action`): Ctrl+W / Ctrl+F4 close it through its unload handlers, Ctrl+R / F5 reload, Ctrl+Shift+R / Ctrl+F5 / Shift+F5 reload past the cache, Alt+Left/Right go back/forward, Ctrl+P prints; every other key is the page's (Electron routed no shortcuts to popups at all). Its system menu (Alt+Space, or a right-click on the title bar; Windows) adds "Copy address". Popups close when the browser quits, by decision: a popup belongs to its opener's page (sign-in, payment), which is gone once the browser is, so keeping the process alive for it (as Electron did) would leave a flow with nothing to report back to. `javascript:`, `data:` and `vbscript:` windows are refused.
- **Links keep their opener's session**: a tab opened from a page is private when the page was and on the opener's container; Ctrl/middle-click opens it behind, a plain `target=_blank` in front, Shift+click a new window (private when the tab was). Plain links clicked with a modifier come through `on_open_urlfrom_tab` (CEF would otherwise load them in the same tab).
- **Private sessions are per tab, as in Electron**: each private tab's web views sit on an in-memory request context of their own (`PrivateSession`, named per tab, kept when the tab moves windows or its view is rebuilt), so cookies and storage reach no other tab; closing the tab drops the context and deletes its cookies a tick later, and in-memory contexts end with the process. Internal pages in private tabs share one in-memory context; a page popup shares its opener's.
- **One process per profile**: the first launch holds `instance.lock` in the data directory; a second launch touches nothing else of the profile (no log, no store) and starts the engine only so CEF's process singleton can hand its command line to the running instance (`on_already_running_app_relaunch`), then exits 0. Its URLs open in new tabs of the last focused non-private window, which comes to the front (a new window when there is none). Windows tests this end to end in the smoke run; elsewhere the lock is the same (std file locks).
- **Load errors** show `renderer/Error` with Electron's `url`, `code`, `desc` (the tab keeps the failed address); aborts and certificate errors (which have their own page) are skipped. A failed http(s) load, and startup after 2.5 s, run the captive-portal probe (ns-shield `captive`) off the loop; a portal opens its sign-in page once, with a notice, and is watched until the network is through. The smoke run never probes (no network).
- **The window title** follows the active tab's title (Electron's `updateWindowTitle`).
- **Glance expand adopts the preview**, as Electron did: the glance's page view becomes the tab's own (re-keyed in `view.rs`, placed where the tab's page was, which goes), so the document, its scroll and form state survive; its own history is added to the tab's tree, so Back steps through it and then returns to where the glance started. A glance in a private tab sits on that tab's own session so its page can become the tab's. A glance that is not showing a web page (a load error) loads its URL in the tab instead.
- **Console signals quit cleanly on Windows only**: Ctrl+C, Ctrl+Break and the console closing save the session and quit (`features/process.rs`, as main.js's SIGINT/SIGTERM/SIGHUP); the handler is added once the engine is up, since the engine installs its own (which quit without saving) and the last one added runs first; on macOS/Linux, SIGINT, SIGTERM and SIGHUP do the same through a thread waiting on them (`signal-hook`; a second signal while quitting is ignored) — written and built for Windows only, never compiled or run on a Unix system (no such build exists yet, E4). A shipped build has no console, so the OS closing its windows is the path there.
- **Dormant containers**: the container GC (6 s after start) drops unnamed containers no tab uses whose jar holds no cookies, as removing a container in Settings does, and deletes the jar's folder (`engine/ns-c-<id>`) once the engine lets go of it (Electron cleared its storage). A folder still held, and the jar of a container removed in Settings, go at the next start, before the engine opens anything (`sweep_container_jars`).
- **Camera and microphone in one request** get one doorhanger that names both ("use your camera and microphone", as permission-prompt.js): a remembered answer is stored for each, either one blocked refuses the pair, and both must be allowed for it to go through unasked.
- **DevTools opens in a window of Northstar's own** (Windows, ns-engine devtools.rs): left to CEF it opened in Chromium's own browser frame, which draws Chromium's logo in its title bar and exposes no handle (no BrowserView, no native window on its browser) to set another icon. It is now a native child (CEF makes DevTools only in its default style) of a plain framed window whose class carries the exe's icon (group 1, the app's) and which takes DevTools' title; its close box closes DevTools through the inspected page, and the window goes once the DevTools browser has closed (on_before_close). Page popups' title bars also show the app's icon now (a window given only the big icon kept the class's small one). Typed or bookmarked `about:` pages other than `about:blank` are searched for, as `chrome://` ones already were: they are the engine's own pages (about:version is chrome://version) and carry its name. Smoke steps 782–789 check the window's class, icon, title and both ways of closing it.
- **Closing a window waits for its browsers**: a window is hidden at once, its remaining views are destroyed (their browsers closed in order), and the window itself closes once those browsers have closed, at most 3 s later (ns-engine views.rs `close_window`). Closed at once, it took tab pages still in it down with their browsers alive (the shell drops a window before its tabs), and Chromium failed a check — the crash at quit in about half the smoke runs, after every check had passed. Smoke runs arm `platform/crashwatch.rs` once they report: any fault after that is printed with its module and offset, a backtrace and the windows being destroyed.
- **Page dialogs are Northstar's own**: alert, confirm, prompt and the leave-page question (beforeunload, "Leave site?" / "Reload site?") show as a card at the top of the page (`assets/js-dialog.html`, features/dialogs.rs) through CEF's JS dialog handler (ns-engine page.rs `Dialogs`). Without it, CEF showed Chromium's own "Leave site?" window and dropped alert/confirm/prompt silently (so Settings' "Clear data", "Remove password" and "Remove extension" confirmations always answered Cancel). Dialogs are tab-modal: each waits on its tab and shows while that tab is on screen. The page's own beforeunload text is not shown (as in Chrome). Closing a page with a dialog open answers it (Leave for the leave-page question, Cancel otherwise) before the browser closes; under Chromium's own dialog, closing that tab crashed the browser. Dialogs from a non-tab view (the chrome, a panel) are cancelled and logged. Smoke steps 760–781 drive each one through the card's IPC and check that no window of the engine's own appears (also for a sign-in request, in both page modes).
- **Sign-in requests (HTTP Basic/Digest/NTLM, and proxy auth) are Northstar's own card** — the page dialog card's `signin` kind: username and password fields, who asks (the site's origin, or "The proxy host:port…"), the server's realm quoted as plain text, a "not private" line over plain http, Sign in / Cancel. CEF's request handler `GetAuthCredentials` (ns-engine page.rs `Browsing::auth_credentials`, IO thread → posted to the UI thread) answers it; **CEF only calls it with `--disable-chrome-login-prompt`** (always set, cef_app.rs): on the Chrome runtime `ChromeContentBrowserClientCef::CreateLoginDelegate` otherwise hands every request with a WebContents to Chromium's own login prompt — its "Sign in" window for off-screen pages (closing that tab crashed the browser), and a silent failure for native-window pages. Behaviour as Chrome's: Cancel shows the server's 401 page; wrong credentials ask again (CEF asks again on the next 401); the card is tab-modal like the other dialogs; a new main-frame navigation in the tab, or closing it, cancels the request and takes the card (`drop_auths`); requests from a non-tab view are cancelled. A login saved for the site (the password store, `get_for_origin`) fills the fields — never in a private tab, never for a proxy — and the prompt saves nothing; private tabs keep the answer only in their own in-memory context's auth cache. Smoke steps 830–838 (smoke/auth.rs): the card with host + realm + the saved login, wrong then right credentials, a private tab offered nothing, Cancel → the 401 page, closing a tab with the card up, no engine window; brand step 781 checks no engine window in both modes. Proxy auth goes the same way but has no smoke fixture (no proxy in the smoke run).
- **Web notifications are Northstar's toasts, not the engine's card** (`features/notify.rs`, Windows): CEF runs Chromium's notification code, which drew its own card (a `Chrome_WidgetWin_1` window) for `new Notification(...)`. Every frame's `Notification` and a service worker registration's `showNotification` / `getNotifications` are replaced by a shim (bridge.rs `NOTIFY`) that behaves like the real API (an `EventTarget` with `onshow/onclick/onclose/onerror`, `close()`, tag replacement, `error` when permission is not granted) and hands the notification to the shell; the engine adds `Notification` only after the document is in, so the shim takes over then (a microtask before any page script). `Notification.permission` and `requestPermission()` stay the engine's, so the stored decision and the permission prompt apply as before; the shell checks the site's decision again (stored, a private tab's override, or Allow without Remember for that tab) and never takes the page's word. A same-site frame uses its page's notifications (an about:blank one as soon as the page reaches it), a cross-origin frame is denied (as Chromium denies it). The toast (WinRT `ToastNotificationManager`, the app's id `com.northstar.native`, `.dev` for dev builds) shows the title, the body, the site's host as attribution and the page's icon (else the tab's favicon; PNG/JPEG/GIF, cached under `<data>/notifications`, never fetched for a private tab) in place of the logo. Clicking it brings up the window and the tab and fires `click`; dismissing it or its timing out, and `close()`, fire `close`; the same site tag replaces the toast on screen. A page's notifications go when its document goes (a new document, the tab closed). The installer's Start menu shortcut makes the app id known to Windows; a run without it (a dev build) names the id under `HKCU\Software\Classes\AppUserModelId\<id>` (Northstar, the app icon written to the data folder) at its first notification, and the uninstaller removes that key. The smoke run never shows a toast nor writes the registry (a sink stands in; steps 800–819). Gaps: a notification from a worker (dedicated, shared or a service worker's own `registration.showNotification`, as for push — which CEF does not deliver anyway) cannot be shimmed and still reaches the engine's card; a click on a `showNotification` notification brings up its tab but fires no `notificationclick` in the service worker, and such notifications go with their tab; a frame reached only through `window.frames` in the same task it was added may see the engine's `Notification`; Windows may refuse to bring the window to the front from a toast click (focus-stealing rules); a toast clicked from the notification centre after the browser quit does nothing. macOS/Linux: not done (the page gets `error`). Whether a site may notify is the shell's stored decision: Chromium remembers every permission it grants or denies (a site it remembers never asks again), so the shell gives every profile's engine settings each stored decision for notifications, location, camera and microphone (`ns_engine::set_site_permission`) at startup and on every change, and takes back answers that were for one page (Allow without Remember, a denial on the way out) once no page holds them, and at quit. After a crash such a one-page answer can stay remembered until that site's decision next changes.
- **The title bar's drag regions** (`ns-engine/src/caption.rs`, Windows): the chrome's `-webkit-app-region: drag` areas hit-test as the window's caption, so a right-click there was the OS's (the system menu) and a press never reached the chrome. As Electron's `system-context-menu` and WM_NCLBUTTONDOWN hook: a right-click opens the chrome's own menu at that point (`chrome-context-menu`) and any press there first closes open popups. It is a thread mouse hook, not the window's procedure: the press goes to Chromium's child window over the chrome (`Chrome_RenderWidgetHostHWND`, which answers the hit test as caption too). Alt+Space still opens the system menu.
- **Copy video frame / Copy image to the clipboard**: Windows puts a PNG plus a bitmap on the clipboard; macOS reads the PNG in through `osascript` (`«class PNGf»`, pbcopy takes text only) and Linux pipes it to `wl-copy --type image/png` or `xclip -t image/png` — those two paths are written but never compiled or run (no macOS/Linux build yet, E4).

## Main-process behaviour (decisions)

- **Window geometry** (`features/winstate.rs`): every move, resize, maximize and fullscreen writes `windowBounds` / `windowState` in Electron's shape; the first window of a run opens there (CEF `initial_bounds` / `initial_show_state`), moved to the primary display's corner when less than 50px of it is on any display. A page's own fullscreen is not saved, a minimized window keeps what was saved.
- **Per-site zoom** (`features/zoom.rs`): `siteZoom` keeps Chromium levels per origin like Electron, written when zoom changes (never from private tabs), applied on every address change. The steps are Chrome's factors (`ZOOM_STEPS`), not Electron's ±0.5 levels.
- **Shortcuts**: the table in `shortcuts.rs` now matches features/shortcuts.js (Ctrl+Shift+J opens the page's DevTools; Ctrl+Alt+Shift+J the chrome's, debug builds only). Escape is claimed only while the focused tab is loading, and stops it. Ctrl+U opens `view-source:` beside the page (the omnibox passes `view-source:http(s)…` through).
- **Permissions**: pointer lock and keyboard lock are allowed; screen sharing asks every time and CEF shares the primary screen on Allow.
- **Tab sleep** also skips tabs capturing camera/microphone/screen (CEF `OnMediaAccessChange`) and tabs with DevTools open. No renderer-process check: sleeping closes the tab's browser, which never takes another tab's page down (Electron crashed the process).
- **Startup switches** (`features/process.rs`): `disable-blink-features=AutomationControlled`, `enable-quic`, `disable-features=FedCm,MediaRouter,…`; `disable-gpu` + `disable-gpu-compositing` when Settings › Performance turned acceleration off (read at startup; `gpu:launched-with` reports what the run started with). Feature lists merge rather than replace.
- **Sandbox** (Windows): renderers, the GPU process and utilities run in Chromium's sandbox, as Electron's tabs did. CEF 138+ no longer ships `cef_sandbox.lib`; the sandbox comes from CEF's bootstrap executable instead, so the shell is `northstar.dll` (ns-app is a `cdylib` exporting `RunWinMain` / `RunConsoleMain`) and `northstar.exe` is CEF's `bootstrap.exe` (`bootstrapc.exe`, the console one, in debug builds), copied by ns-app's build.rs with the app's icon and version information written into it (Task Manager shows "Northstar"). The bootstrap starts the sandbox and hands it to every process (`Config::sandbox_info`; helper processes go straight to the engine and touch nothing on disk). The smoke run checks that renderers run at untrusted integrity (step 640). A release ships and signs both files with the same certificate (package.ps1). `NORTHSTAR_ENGINE_SWITCHES=no-sandbox` turns it off in a debug build. Not yet: Chromium's AppContainer-sandboxed utilities need their install folder readable by `ALL APPLICATION PACKAGES` (Chrome's installer adds that ACL); without it a run logs "Sandbox cannot access executable" once and that utility does not start — nothing the smoke run uses, but the installer should grant it.
- **Debugging channels**: a shipped (release) build exits on `--remote-debugging-port/-pipe/-address`, and ignores `NORTHSTAR_ENGINE_SWITCHES` entirely — anything able to set that variable could otherwise open the same channel. Debug builds honour both; no extra dev flag, since a flag a release honours is one malware can pass.
- **App id**: `com.northstar.native` (release) / `com.northstar.native.dev` (debug), set before any window; the installer stamps the release id on its Start menu shortcut (`System.AppUserModel.ID`). Not Electron's `com.northstar.browser`, so the two builds installed side by side do not group together.

## Panels fade in (Windows)

A panel's popup window fades in as it shows (`popup::fade_in`): the window
is made layered at alpha 0, shown, raised to opaque in six 20 ms steps, and
the layered style is removed at the end, so a shown panel composes as any
window. Off when Windows' "Show animations" is off
(`SPI_GETCLIENTAREAANIMATION`, the system's reduced motion). Hiding stays
instant (as menus close in Chrome). Sampled on screen every ~12 ms at the
card's top (this machine, software compositing): with the fade the pixel
rises monotonically from the page behind to the card colour over ~140 ms;
without it, a re-shown panel first showed one frame of its previous
contents (e.g. `3a3939` before `201e1e`) and a first show a grey frame —
the fade hides the stale frame and softens the first. Not verified on
GPU compositing (this machine's GPU process fails): if a layered window
showed its GPU content wrongly there, it would be for the 120 ms of the
fade only, since the style goes afterwards. Smoke 696 checks a shown
panel is no longer layered.

## Accessibility (Windows)

Checked with UI Automation (`uia-tree.ps1 -ProcessId <pid>`, the
UIAutomationClient tree a screen reader walks; the first query switches
Chromium's accessibility on). The browser window is a `Window` named after
the active tab; under it the chrome is a `Document` ("Northstar") whose
toolbar buttons, address field (ComboBox "Address and search") and tab rows
carry their labels; each page is a `Document` named after its page inside
its own native child window; each panel (menus, downloads, prompts, glance,
extension popups, side panel) is a popup window owned by the browser window,
with its `Document` inside. Those windows were unnamed panes: the page's
window is now named after its page title (`set_view_title` → its window
text), and each panel's popup window after what it is ("Context menu",
"Downloads", "Find in page", … — `overlays::accessible_name`; its CEF title
and window text, since Chromium does not give a menu-type widget's title to
its window). Smoke 695–696 check the window texts UIA reads. Not done: the
panel names are English only (the UI's own strings are translated), and a
real screen reader (NVDA, Narrator) was not run here.

## Startup and memory (measured)

Debug build, this machine (Windows 11; its GPU process fails at startup and
Chromium falls back to software), a fresh smoke profile, three runs each.
The log records every launch (`startup: … ms after launch`, `features/process.rs`);
smoke steps 687–694 print them and check they are there.

| | before | after |
|---|---|---|
| profile open (store, shield lists) | 17 ms | 17 ms |
| engine ready (CEF initialised) | 110–116 ms | same |
| chrome document loaded | 264–336 ms | same |
| first tab (new-tab page) loaded | 353–665 ms | same |
| chrome's first contentful paint | 860–1022 ms | same; **281–296 ms** with graphics acceleration off |
| a new tab's page, Ctrl+T to loaded | ≤ 100 ms (the step polls at 100 ms) | same |
| memory, chrome + one new-tab page | 239–252 MB private, 9 processes | same |
| each further tab (an ordinary page on a site of its own) | 73–75 MB, one renderer process | same |
| given back by sleeping it | 64 MB (~87%) | same |

What the numbers say, and what was done:

- **Nothing on the UI thread is worth deferring**: the profile opens in 17 ms
  and the engine is up at ~110 ms; the slow start-up jobs (captive-portal
  probe 2.5 s, container GC 6 s, update check 15 s) already wait. The first
  tab is made as soon as the chrome loads and is ready before the chrome
  first paints.
- **The ~600 ms between the chrome loading and its first paint is the
  failing GPU process** (the same run with `disable-gpu` paints at ~290 ms).
  That is this machine's driver, not the shell; Settings › Performance
  (graphics acceleration off) is the remedy there. Chromium does not
  remember a GPU failure between launches, and CEF reports none, so the
  shell cannot switch it off by itself without guessing.
- **The new-tab page is not preloaded**: it already opens within one 100 ms
  poll, and a spare page kept warm per session (normal, private, each
  container) would cost ~75 MB each to save less than that.
- **Tab sleep is tuned for this engine**: a tab is a renderer process of its
  own here and sleeping it (closing its browser) gives back ~87% of it, so
  sleeping is cheap and worth more than in Electron. The setting stays
  30 minutes (as Electron), but when the machine is short of memory (≥ 85%
  of physical memory in use, `GlobalMemoryStatusEx`) idle tabs sleep after
  5 minutes (or the setting, if shorter); the same exemptions apply
  (audio, edits, capture, PiP, DevTools, notifications, pinned, private).
  Other systems use the setting alone for now (E4).

## Testing

- `cargo test` — the pure crates (the default members) carry the unit vectors
  ported from `tests/unit.js` (theme derivation, URL rules, omnibox ranking,
  nav history); no CEF needed.
- `powershell -File cef-dev.ps1 -Test -Smoke` — builds the shell and the
  engine examples on CEF, copies the engine runtime next to them, runs
  `ns-app`'s and `ns-engine`'s unit tests, then the smoke run: a window driven
  through tabs, overlays, the shield, themes, reader, glance, media, history,
  downloads, containers, extensions, updates, the safety prompts (password save, hung page, crash page, certificate interstitial on a local HTTPS server with a certificate made for the run) and the main-process behaviour (window geometry, site zoom, shortcuts, screen sharing, page-menu link and video rows, switches, app id, container GC) over the real IPC path (179
  checks), exiting non-zero on any failure, in a temporary profile with local
  stand-in sites. `NORTHSTAR_SHOTS=<dir>` also saves screenshots (window
  captures, which draw popups square; add
  `NORTHSTAR_SHOTS_SCREEN=1` to capture what is on screen instead: the smoke
  window is lifted above other windows for each shot). Before each step of a
  run with shots, every window's chrome answers a requestAnimationFrame round
  trip over IPC (a minimized window is restored first), and a smoke run starts
  with Chromium's occlusion tracking off (`CalculateNativeWinOcclusion`,
  `disable-backgrounding-occluded-windows`): a covered window used to stop
  painting, leaving shots stale or blank;
  `NORTHSTAR_ENGINE_SWITCHES=a,b=c` adds engine switches for diagnosis (debug builds only);
  `NORTHSTAR_SMOKE_FROM=<step>` starts at a later step (for steps that stand alone).
- Smoke steps wait for what they check, not for a fixed time: `wait_for`
  holds the next step until a condition holds (looked at every 100 ms, up to
  a generous deadline, after which the step's checks report what never
  came), `probe_until` re-asks a page or chrome probe until its answer
  arrives, `page_ready` is "this tab has loaded the page titled X". Fixed
  sleeps remain only where a step must let time pass (the hang watchdog's
  interval, a theme change made while a page is in the background). The
  flakes seen with several builds running at once were all a fixed sleep
  outrun by a slow load, IPC round trip or tick thread — plus "context menu
  overlay opens", which was checked 2.5 s after opening, long enough for
  another program taking the focus to dismiss the menu (correctly); it is
  now checked as it opens.
- `NORTHSTAR_SMOKE_FROM=<step>` starts the run at that step (the window and the seeded
  extension are there; earlier steps' state is not) — e.g. `600` for the extension steps
  (600–616: run-time badges, titles, popups and side panels, DevTools pages, sign-in flows,
  the store's channels, a live removal), which need no other step.
- Steps 800–819 check web notifications (features/notify.rs) without a real toast: the content handed to the toast sink, a simulated click (the tab comes up, `click` fires), `close()`, a dismissal, tag replacement, a blocked site (also one sending the shell a notification itself), frames, a service worker's, a private tab, and that the engine shows no window; `NORTHSTAR_SMOKE_FROM=800` runs them alone.
- `NORTHSTAR_OSR=1` runs the smoke with off-screen page views (Engine: CEF,
  item 2); steps 720–725 then check the anti-aliased corner on screen, a
  click and typing posted to a page's input window, a `<select>` popup
  opening and closing on a choice, and the see-through glance backdrop
  (they are skipped in the default mode). Steps 870–876 check drag and
  drop, touch and the IME there: text and a file dropped through the input
  window's OLE drop target reach the page's `drop` handler, a drag the page
  starts puts its text in the system drag's data object (built, not run),
  touch and pen reach the page as `touch`/`pen` pointer events, and an IME
  reconversion request gets a double-clicked word. Steps 900–906 (also off-screen
  only) read the composited window pixel by pixel: the split divider's grip
  and a pane handle's strip show the pane beneath (dark and light theme),
  the drop sheet's wash shows the pane and a change the page makes under it
  (live, not a snapshot), and on screen the app menu's OS shadow falls on
  the page (skipped when another program covers the window). `cargo run -p ns-engine --example
  osr` checks the corner and prints frame timings.
- Steps 850–855 (off-screen mode only) read a fixture page as a screen
  reader would: a UI Automation client on its own thread
  (`ElementFromHandle` on the page's input window) finds the heading, link,
  button and labelled field with their roles, names and value and the
  button's box on screen; a WinEvent hook hears the focus move to the field
  and resolves it (`AccessibleObjectFromEvent`); the client sees the field
  focused and presses the button by its default action.
  `NORTHSTAR_OSR=1` with `NORTHSTAR_SMOKE_FROM=850` runs them alone.
- `NORTHSTAR_SMOKE_REAL_INPUT=1` adds steps 530–548, driven by real OS input
  (Win32 `SendInput`, so they move the user's own mouse and are off by
  default): a click on a page's native child window gives it the keyboard,
  a click into the omnibox and typing move it to the chrome and back, and
  drags on the sidebar's edge and the split divider follow the pointer, and a
  right-click on the title bar's drag region opens the chrome's menu (a click
  there closes it).
  `NORTHSTAR_SMOKE_REAL_INPUT=only` runs just those steps (a few seconds
  of the mouse instead of a whole run). Results are read from app state and
  probes. Every input first checks that
  the smoke window is in the foreground and under the pointer; otherwise the
  gesture stops (button released) and the steps are skipped, not failed.
  The cursor is put back afterwards. Alt+Tab and IME are not covered.
  What they found and fixed: a press on the chrome while a page's native
  window holds the keyboard now moves the keyboard back first (the UI
  thread's mouse hook, before the press is delivered: the pages are blurred
  and the browser window takes it — the Views focus never saw the page take
  it, so it would not move it back itself); and the chrome no longer hears
  its own clicks as page clicks (it runs the same preload, and the echo
  blurred the address bar it had just focused). All seven pass.
- `powershell -File package.ps1` — portable release in `rust/dist/Northstar` (the exe, the engine runtime, `resources/`), plus the updater's release assets (`Northstar-native-win-x64.zip` + `.sha256`).
