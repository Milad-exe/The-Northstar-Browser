# ns-app — how the shell fits together

## Surfaces

Every window is a frameless `tao` window holding WebView2 child views:

| View | `ViewKey` | Built by | Preload |
|---|---|---|---|
| Chrome (`renderer/Browser`) | `Chrome(w)` | `App::open_window` | `preload.js` + `assets/chrome-frame.js` |
| Tab | `Tab(w, idx)` | `App::create_tab` / `rebuild_tab_view` / `activate` (lazy) | `preload.js`, or `settings-preload.js` for Settings |
| Overlay panel | `Overlay(w, name)` | `App::ensure_overlay` (registry in `overlays.rs`) | its own `*-preload.js` |

The `ViewKey` is encoded into the wry webview id, so every callback and every
IPC request knows its sender.

## IPC

`assets/bridge.js` gives each preload a fake `require('electron')`.
`ipcRenderer.send/invoke/sendSync` POST to `http://nsipc.localhost/{send,invoke,sync}`;
`ipc.rs` turns that into `UserEvent::Ipc`, the loop calls `handlers::route`,
and the reply goes back through the deferred responder. Host → page:
`BrowserWindow::emit` (chrome), `emit_all` (chrome + internal pages + overlays),
`App::overlay_emit` (queued until the overlay page has loaded).

`Call::trusted` is true only for requests whose Origin/Referer is
`http://northstar.localhost` — web pages can reach the protocol but get only
the `PUBLIC` channels in `handlers.rs`.

## Feature areas

`src/features/*.rs` each own a slice of the browser. Contract (features/mod.rs):

- `route(app, target, call) -> Option<Reply>` — asked before the shell's table.
- `on_event` — every non-IPC `UserEvent`, just before the shell handles it.
  Background threads post back with `UserEvent::Feature(area, kind, data)`
  via `crate::app::post(&app.proxy, …)`.
- `on_view_created(app, key)` — attach WebView2 COM handlers
  (`view.webview()` / `view.controller()` from `wry::WebViewExtWindows`).
- `on_window_ready`, `on_tick` (~1 s), `on_quit`.
- State lives in `app.ext.<area>`.

## Rules carried over from the Electron build

- Geometry constants in `window.rs` mirror `renderer/styles/ui.css` METRICS.
- Persisted settings must exist in ns-store's DEFAULTS; `State::set` refuses others.
- Never swallow errors: log them (`log::warn!`/`error!`).
- Private windows/tabs: nothing persisted, no remote favicon/suggest.
- The native build has its own profile (`%APPDATA%\Northstar Native`); the
  Electron profile is import-only.

## Testing

- `cargo test --workspace`
- `cargo run -p ns-app -- --smoke` — boots a real window, drives it through the
  real IPC path, exits non-zero on failure. Uses a throwaway profile.
- `NORTHSTAR_SHOTS=<dir> cargo run -p ns-app -- --smoke` — also saves composited
  window screenshots (chrome + page + overlays) at each step.
- `cargo run -p ns-app -- --data-dir <dir> [url…]` — run against a scratch profile.
