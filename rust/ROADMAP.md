# Northstar native — roadmap

A Rust rebuild of the Northstar main process.

> **Engine change in progress: WebView2 → CEF.** Northstar is cross-platform
> and does not use a system WebView. The shell described below (M0–M7) runs
> on WebView2 through `wry`; it is being moved onto the Chromium Embedded
> Framework. See [Engine: CEF](#engine-cef) for the decision, what the spike
> proved, and the migration plan. Everything above the engine layer (the
> pure crates, `renderer/`, the preloads, the feature logic) carries over.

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
   downloads) carries over and installs, removals and switches apply on the
   next launch. Toolbar buttons and popups need our own host: the chrome's
   button opens the extension's `chrome-extension://…/popup.html` in a panel
   overlay (to prove in E2).
2. **Windowed browsers cannot be transparent** (only off-screen rendering
   can). Overlay panels are opaque rectangles: a card fills its view in the
   theme's panel colour, and rounded corners need per-OS native clipping
   (Windows region, macOS layer corner radius; none on Linux).
3. **Build and ship:** CEF is ~600 MB unpacked (downloaded once by the
   `cef-dll-sys` build script; `CEF_PATH` keeps it outside `target/`), its
   wrapper builds with CMake + Ninja, the runtime files sit next to the
   binary, and macOS needs the helper app bundle (`bundle-cef-app`).

**Migration plan:**

| | Phase | Work |
|---|---|---|
| E0 | Spike | done — the hard parts proven on Windows |
| E1 | Engine layer | **done** (`crates/ns-engine`; `cargo run -p ns-engine --example chrome` boots the real chrome page with the real bridge and preload) — an `ns-engine` interface the shell codes against: create a view (role, URL, profile, preload), bounds / visibility / stacking, navigation (load, back/forward, reload, stop), script evaluation, the DevTools protocol, and the events the shell consumes (title, URL, loading, favicon, audio, fullscreen, new window, download, permission, context menu, keys, find) |
| E2 | CEF backend | **in progress** — done: Views windows (frameless, native drag regions), the chrome / page-layer / overlay placements, `northstar://` (display-isolated) pages and IPC with parked replies, trust by the requesting frame's URL, bridge + preload injection, per-profile and private request contexts, DevTools-protocol calls; to do: downloads, permissions, context menus, find, the request filter, cookies, and keeping Chromium from adopting another browser's registry-installed extensions. That interface on CEF: Views windows and overlays, `northstar://` pages and IPC routes (deferred replies continue the parked request), preload delivery through the browser's `extra_info`, one `RequestContext` per Space/container profile, `on_before_resource_load` for the shield |
| E3 | Shell port | `ns-app` moves from `wry`/`tao`/WebView2 COM onto the engine layer feature by feature (shell and tabs first, then the areas under `features/`), the smoke run kept green at each step; the WebView2 backend is deleted at the end |
| E4 | OS services | everything still Windows-only gets a per-OS path: the store key (DPAPI → macOS Keychain / Secret Service), browser-import locations, the real-cursor polls (peek, sidebar drag), window capture for the smoke run |
| E5 | Packaging | per-OS bundles (`bundle-cef-app`: Windows exe + runtime, macOS `.app` with helpers, Linux tree), signed where the OS needs it; the updater's release assets per OS |

## What is rebuilt, what is reused

| Layer | Electron build | Native build |
|---|---|---|
| Process/windowing | `main.js`, `features/window-manager.js` | `ns-app` (tao event loop, one native window per browser window) |
| Page/overlay views | `WebContentsView` | wry child webviews (one HWND each), z-ordered by the host |
| Main-process logic (`features/`, `ipc/`) | JavaScript | Rust crates below |
| IPC | `ipcMain` / `ipcRenderer` | `nsipc` custom protocol: async `fetch` for send/invoke, synchronous XHR for `sendSync`, `evaluate_script` for host→page events |
| Preloads (`preload/*.js`) | Electron preload | **Reused unmodified**, run inside a wrapper that supplies a shim `require('electron')` (`ns-app/assets/bridge.js`) |
| Chrome UI + overlays (`renderer/`) | HTML/CSS/JS over `file://` | **Reused**, served from `http://northstar.localhost/` by a custom protocol |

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
| `ns-app` | The `northstar` binary: windows, tab/overlay views, IPC router, protocols, shortcuts, WebView2 event wiring (being moved onto CEF) | all of the above |
| `ns-cef-spike` | The CEF spike: Views window, overlays, `northstar://` scheme, bridge injection, IPC round trips | `cef` |

## Milestones

| | Milestone | State |
|---|---|---|
| M0 | Bridge: asset + `nsipc` protocols, preload shim, origin trust | done |
| M1 | Shell: frameless window, chrome view, tab views on the mirrored geometry, tab lifecycle and page events | done |
| M2 | Model: Spaces with per-space WebView2 profiles, folders, pinned, Essentials, session save/restore (lazy tabs), recently closed, tab sleep | done (`features/session`) |
| M3 | Omnibox & data: suggestions overlay, history, bookmarks (+ bar menus, prompt, folder dropdown), search engines, favicons | done (`features/library`) |
| M4 | Overlays & pages: app menu, context menus (chrome + page), downloads, find, site info, permissions, hover card, page actions; NTP / History / Bookmarks / Settings | done (`features/panels`, `features/looks`) |
| M5 | Theming: derivation, per-space themes, CSS on every surface, theme panel, colour scheme | done (`features/looks`) |
| M6 | Privacy: request filtering, HTTPS upgrade, param stripping, privacy headers, private windows | done (`netfilter.rs` + ns-shield) |
| M7 | Extras: split view (basic), zoom, mute, DevTools, packaging; glance, reader view, picture-in-picture; focus mode + short-form blocker; mini media player; import from Chromium-family browsers and Firefox; self-update; compact mode's edge peek | done (`features/reading`, `features/focus`, `features/mini`, `features/update`, `features/peek`, `ns-store::browser_import`) |

## Known gaps (engine-bound)

- **Extensions: no toolbar host**: extensions run (content scripts, request blocking, background workers) in the web profiles via `AddBrowserExtension`, installed from a folder, a .crx/.zip, or a store id/link in Settings (signatures checked, ids bound to the signing key). WebView2 has no host for toolbar buttons, popups or side panels, and the store page's own "Add" button does nothing; internal pages run in their own extension-free profile.
- **Widevine**: WebView2 plays PlayReady; the castlabs Widevine/VMP signing
  path has no equivalent.
- **declarativeNetRequest / per-extension proxies**: Electron-extension-only.
- **Auto-update needs native release assets**: the updater installs only from a GitHub release that carries `Northstar-native-win-x64.zip` and its `.sha256` (both written by `package.ps1`); releases with only the Electron installers offer this build nothing.
- **Safari import**: macOS-only in the Electron build; this build is Windows-only, so it is not offered.
- **Spellcheck languages**: WebView2 uses the OS checker; the setting is stored but has no effect.
- **Glance expand reloads**: Electron adopts the preview's view as the tab's own; a WebView2 view's identity is fixed at creation, so expanding loads the previewed URL into the tab (usually from cache) and scroll position is not carried over.

## Testing

- `cargo test` — pure crates carry the unit vectors ported from
  `tests/unit.js` (theme derivation, URL rules, omnibox ranking, nav history).
  (The default members; the CEF spike builds with `cef-dev.ps1`.)
- `cargo run -p ns-app -- --smoke` — boots a window, drives tabs, overlays,
  the shield and themes through the real IPC path (71 checks) and exits
  non-zero on any failure. `NORTHSTAR_SHOTS=<dir>` also saves screenshots.
- `powershell -File package.ps1` — portable release in `rust/dist/Northstar`, plus the updater's release assets (`Northstar-native-win-x64.zip` + `.sha256`).
