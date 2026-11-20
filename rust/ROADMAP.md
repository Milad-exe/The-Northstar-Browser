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

- **M0 — Bridge.** Workspace, `northstar.localhost` asset protocol, `nsipc`
  protocol, preload shim. Chrome page boots with bridges exposed. ✅ spike
- **M1 — Shell.** Window controls, chrome view, tab views placed by the
  mirrored geometry constants, tab create/close/switch/navigate, title/url/
  favicon/loading/nav-state events back to the chrome.
- **M2 — Model.** Spaces (with per-space WebView2 profiles), folders, pinned,
  essentials, visual order, session save/restore, recently closed.
- **M3 — Omnibox & data.** Suggestions overlay, history, bookmarks (+ bar,
  prompt, folder dropdown), search engines, favicons.
- **M4 — Overlays & internal pages.** Menu, context menu, downloads, find,
  site info, NTP / History / Bookmarks / Settings pages.
- **M5 — Theming.** Theme derivation, per-space themes, CSS injection into
  every surface, `theme-changed` broadcast.
- **M6 — Privacy.** Network blocking via `WebResourceRequested`, HTTPS
  upgrade, param stripping, private windows (in-private profiles).
- **M7 — Extras.** Split view, glance, reader, focus mode, tab sleep, zoom,
  mini-player, passwords, import.

## Known gaps (engine-bound)

- **Chrome Web Store extensions**: WebView2 can load *unpacked* extensions per
  profile (`AddBrowserExtension`) but has no `chrome.*` host for browser
  actions/side panels; the store flow and `<browser-action-list>` are out.
- **Widevine**: WebView2 plays PlayReady; the castlabs Widevine/VMP signing
  path has no equivalent.
- **declarativeNetRequest / per-extension proxies**: Electron-extension-only.
- **Auto-update**: electron-updater has no counterpart yet.

## Testing

- `cargo test --workspace` — pure crates carry the unit vectors ported from
  `tests/unit.js` (theme derivation, URL rules, omnibox ranking, nav history).
- `cargo run -p ns-app -- --smoke` — boots a window, opens/navigates/closes
  tabs through the real IPC path and exits non-zero on any failure.
