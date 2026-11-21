# Northstar native — roadmap

A Rust rebuild of the Northstar main process. The browser engine becomes the
system WebView2 runtime (Chromium-based, the same engine family Electron
ships), driven through `wry` + `tao`, with raw `ICoreWebView2` COM access via
`webview2-com` where wry stops.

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
| `ns-app` | The `northstar` binary: windows, tab/overlay views, IPC router, protocols, shortcuts, WebView2 event wiring | all of the above |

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

- `cargo test --workspace` — pure crates carry the unit vectors ported from
  `tests/unit.js` (theme derivation, URL rules, omnibox ranking, nav history).
- `cargo run -p ns-app -- --smoke` — boots a window, drives tabs, overlays,
  the shield and themes through the real IPC path (71 checks) and exits
  non-zero on any failure. `NORTHSTAR_SHOTS=<dir>` also saves screenshots.
- `powershell -File package.ps1` — portable release in `rust/dist/Northstar`, plus the updater's release assets (`Northstar-native-win-x64.zip` + `.sha256`).
