# Architecture

How the native build is put together, what holds it back from easy change,
and the target shape. ROADMAP.md says *what* the browser does and why;
this file says *where* code goes.

## Crates today

| Crate | Lines | Role |
|---|---|---|
| `ns-engine` | ~10k | CEF behind a small API: windows, views, placement, page handlers, off-screen rendering, accessibility. The only crate that names `cef`. |
| `ns-app` | ~31k | The shell: IPC routing, the feature areas, the smoke run. Reuses the Electron build's `renderer/` and `preload/` unchanged. |
| `ns-store` | ~6.8k | Profile data: bookmarks, history, passwords (encrypted), sessions, browser import. |
| `ns-core` | ~3.7k | Pure logic shared with tests: omnibox ranking, URL rules. |
| `ns-shield` | ~1.4k | Ad and tracker filtering. |
| `ns-theme` | ~2.5k | Theme derivation (OKLCH) and the theme registry. |
| `ns-setup` | ~1.8k | The Windows installer and uninstaller. |
| `ns-cef-spike` | ~0.5k | The first CEF experiment; nothing depends on it. |

The dependency direction is sound: `ns-app` → `ns-engine` / `ns-store` /
`ns-core` / `ns-shield` / `ns-theme`; nothing points back at `ns-app`, and
CEF never leaks past `ns-engine`.

## Review (SOLID and ease of change)

What is already right:
- **Dependency inversion at the engine boundary.** The shell talks to
  `ns_engine::{create_view, Event, …}`, never to CEF; the engine reports
  through one `Event` enum. Swapping or upgrading CEF touches one crate.
- **Feature areas own their state.** Each area keeps a `State` slot in
  `features::Ext`; areas reach into each other's state in two places only.
- **Pure logic lives in small crates** (`ns-core`, `ns-theme`, `ns-shield`)
  with unit tests and no UI.

What makes change harder than it should be:

1. **Open/closed: adding a feature means editing seven lists.**
   `features/mod.rs` calls each area by hand from `route`, `on_event`,
   `after_event`, `on_view_created`, `on_window_ready`, `on_tick` and
   `on_quit`. A new area (or a new hook) means touching every list, and
   forgetting one fails silently.
2. **Hidden ordering.** Six areas notice a setting change by intercepting
   the `settings-set` channel in `route` and returning `None` so the call
   falls through; that only works because those areas are asked first (a
   comment in `route` says so). Reordering the list breaks them quietly.
3. **Single responsibility: `handlers.rs`** answers 116 channels of the
   shell's own in one match (tabs, windows, settings, the omnibox, …), and
   the engine's **`views.rs`** (2,000 lines) holds windows, views,
   placement, focus, DevTools calls and the CEF client together. The smoke
   run's main steps (`smoke.rs`, 1,400 lines) are one function.
4. **State in two styles.** Most areas keep state in `Ext`; six keep it in
   `thread_local!`s (dialogs, reading, menubar, com, theme, drag). The
   thread-locals are invisible to anything that resets or inspects state.
5. **Vendors used directly.** In `ns-app`, the `windows` crate is called
   from ten files (capture, crash watch, toasts, process, sleep, update,
   handlers, …) besides the two platform modules (`os.rs`, `pointer.rs`);
   `ureq` from four, `sha2` from five, `zip` from two, `rsa`/`p256` from
   one. Each is a place a platform port or a library change has to visit.
   *(Done: see the facades in the target shape.)*

## Target shape

- **One `Feature` trait** with a default no-op for every hook (`route`,
  `on_event`, `after_event`, `on_view_created`, `on_window_ready`,
  `on_tick`, `on_quit`, `on_setting`), and **one registry list** in
  `features/mod.rs`. Adding an area = one `impl Feature` and one line.
  Order in the list stays meaningful only where it is documented.
  *Done:* `features::Feature` and `AREAS`. One list cannot keep the seven
  old lists' orders (they disagreed), so it keeps `route`'s order — the one
  where order decides who answers a shared channel — with update moved to
  the end (its quit swaps files last); the other hooks were checked to
  touch only their own area's state for a given event. `AREAS`'s comment
  lists where order matters.
- **`on_setting(key, value)`**: the settings handler tells every area after
  a setting is stored, so no area intercepts `settings-set` any more.
  *Done* (smoke 990–993 check the switches that had no smoke cover).
- **Areas keep state in `Ext`**, not thread-locals, unless a callback from
  another thread needs it (then say why at the declaration).
  *Done* for dialogs and panels/com's Save-as holds and find terms. Kept,
  each saying why: the drop-sheet and glance snapshot generations (read in
  DevTools callbacks), the menu bar's keys (view.rs `translate`), the
  first-paint script (`build_view` has no app) and com's Save-as prompt
  flag (smoke's main steps set it without the app — move it once those
  steps take `app`).
- **`handlers.rs` split by subject** (`handlers/{tabs,windows,settings,
  omnibox,misc}.rs`) behind the same `route` entry point; the engine's
  `views.rs` split into `views/{window,view,placement,focus,client}.rs`;
  `smoke.rs` keeps the runner and moves its steps to `smoke/main_steps.rs`.
  *Done* for handlers: `handlers/{settings,windows,tabs,menus,omnibox,actions}.rs`
  behind `handlers::route`; the `PUBLIC` list stays in `handlers/mod.rs`.
  *Done for the engine and the smoke run:* `views/` holds `mod.rs` (the
  registry the modules share, re-exporting each) and `window`, `view`,
  `context` (profiles' request contexts), `placement`, `focus`, `commands`
  (queued view commands), `devtools_calls` and `client` (the CEF client and
  its per-view handlers). `page.rs` became `page/` the same way
  (`downloads`, `permissions`, `dialogs`, `menu`, `auth`, `find`,
  `certificates`, `requests`), each module keeping its own pending
  callbacks. The smoke run's steps 0–52 are in `smoke/main_steps.rs`, 60–99
  in `smoke/layout.rs`, 100–119 in `smoke/tools.rs`. `osr.rs` stays one
  file: its input, IME, drag, touch, text and accessibility parts are
  already `osr_*` modules, and what is left shares the compositor's state.
- **Facades for vendors** (done) — the rest of the code depends on our own
  small interfaces, not on the library:
  - `platform` (ns-app `src/platform/`): every Windows call the shell makes,
    one file per capability — `capture` (the smoke run's window shots),
    `clipboard`, `crashwatch`, `pointer` (the real cursor), `shell` (open,
    show in folder, the Downloads folder, the default-browser registry, the
    app id and its registry name), `system` (memory load, screen reader,
    console signals, child integrity levels), `toast`, `window` (the smoke
    run's window queries) — with the macOS/Linux branches behind `#[cfg]`
    inside the same functions. Nothing else in `ns-app` names `windows::`
    except the smoke run's input and UI Automation harnesses
    (`smoke/real_input.rs`, `uia.rs`, `osr.rs`, `osr_input.rs`,
    `osr_a11y.rs`): they drive Windows as a user or an assistive tool would,
    which is the test, not the browser. The updater's file replacement is
    plain `std::fs` (renames), so it needed no platform call.
  - `net` (ns-app `src/net.rs`): `net::get(url, timeout)` with headers and a
    user agent, then the body under a size cap (with progress if wanted),
    over `ureq` and its rustls TLS. No `get_to_file`: no caller writes a
    download straight to disk (updates are checked in memory first).
  - `codec` (ns-app `src/codec.rs`): SHA-256 (bytes, files, hex), signature
    checks (RSA PKCS#1 v1.5 / ECDSA P-256 over SHA-256, the CRX2 RSA/SHA-1),
    zip reading (escaping names flagged) and the fixtures' zip writer and
    P-256 key, over `sha2`/`rsa`/`p256`/`zip`.
  - The other crates keep their own small door where they use a vendor:
    `ns-shield` (`captive::probe_url`, `lists::download` over `ureq`),
    `ns-setup` (`payload::unpack` over `zip`; `win.rs` is its Windows
    module), `ns-store` (`crypto.rs` over DPAPI and AES). No crate depends
    on `ns-app`'s facades.
  - The engine stays the facade for CEF.

## Where new code goes

- A new browser feature: a new area under `features/`, implementing
  `Feature`; its IPC channels in its `route`, its state in an `Ext` slot.
- A new engine capability (a CEF handler, a new event): `ns-engine`, exposed
  as a function or an `Event` variant — never `cef` types in `ns-app`.
- Anything OS-specific in the shell: `platform`. Anything that talks HTTP:
  `net`. Hashing, signatures, archives: `codec`.
- Pure rules (parsing, ranking, derivation): a small crate or module with
  unit tests and no UI.
- A behaviour change: a smoke step in its own range (`smoke/*.rs`), run in
  both page modes.

## Development and release builds

Test code never ships. ns-app and ns-engine each have a `dev` Cargo feature,
on by default (so `cargo build`, `cef-dev.ps1` and `npm run native:start` /
`native:test` get it); ns-app's `dev` turns on ns-engine's. The release build
(`package.ps1`, run by `build-installer.bat` / `npm run native:dist`) builds
with `--no-default-features`, so these are not in it:

- the smoke run (`smoke/`, the `--smoke` flag, its probe channel and event),
  the crash watch, the smoke run's window capture and window queries, the
  test pages (`__ns/fixtures/`), the fixtures' zip writer and signing key;
- feature areas' test queries and sinks (marked `#[cfg(feature = "dev")]`),
  and `App::smoke()`, which is constant-false there, so its branches compile
  away;
- the engine's test hooks (`osr_input`, `caption_probe`, `page_is_rounded`,
  frame statistics, the popup keys and the probes behind them).

`package.ps1` also leaves out the Style Guide page and the notes (`*.md`)
that sit beside the UI code, and fails the build if the binary carries a
smoke-run marker or the package a developer file (`Assert-NoDevContent`).
New test-only code: put it under `smoke/`, or mark it
`#[cfg(feature = "dev")]`; `cargo check -p ns-app --no-default-features`
must stay free of warnings (an unused item there is test code that ships).
