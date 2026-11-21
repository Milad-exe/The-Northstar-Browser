//! The application: every window, the shared WebView2 context and the
//! dispatch of page events. IPC channels live in handlers.rs.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use serde_json::{json, Value};
use tao::{
    event_loop::{EventLoopProxy, EventLoopWindowTarget},
    window::WindowBuilder,
};
use wry::{WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows};

use crate::{
    assets, bridge,
    event::UserEvent,
    ipc::{self, ViewKey},
    shortcuts,
    state::State,
    window::{Bounds, BrowserWindow, Layout, Tab},
    wv2,
};

pub type Proxy = Arc<Mutex<EventLoopProxy<UserEvent>>>;
pub type Target = EventLoopWindowTarget<UserEvent>;

pub struct ViewOpts {
    pub preload: &'static str,
    pub chrome: bool,
    pub transparent: bool,
    pub private: bool,
    pub visible: bool,
    pub page: bool,
    /// WebView2 profile (cookie jar) — one per Space; `None` = the default.
    pub profile: Option<String>,
}

/// The WebView2 profile of the browser's own surfaces: the chrome, the
/// overlays and every internal page. Extensions are never installed in it, so
/// no extension script runs beside trusted IPC; web pages live in their
/// space's (or container's) profile instead, and a tab crossing between the
/// two gets a view built in the other.
pub const UI_PROFILE: &str = "ns-ui";

/// Where an internal token is served.
pub fn internal_url(token: &str) -> Option<String> {
    let (page, section) = token.split_once('/').map(|(a, b)| (a, Some(b))).unwrap_or((token, None));
    let file = match page {
        "home" => "renderer/NewTab/index.html",
        "settings" => "renderer/Settings/index.html",
        "history" => "renderer/History/index.html",
        "bookmarks" => "renderer/Bookmarks/index.html",
        _ => return None,
    };
    Some(match section {
        Some(s) if !s.is_empty() => format!("{}#{s}", assets::url(file)),
        _ => assets::url(file),
    })
}

/// The token a loaded app URL stands for (internalTokenFor).
pub fn token_for(url: &str) -> Option<String> {
    if !assets::is_internal(url) {
        return None;
    }
    let path = &url[assets::ORIGIN.len()..];
    let hash = path.split_once('#').map(|(_, h)| h).unwrap_or("");
    if path.starts_with("/renderer/NewTab/") {
        Some("home".into())
    } else if path.starts_with("/renderer/Settings/") {
        Some(if hash.is_empty() { "settings".into() } else { format!("settings/{hash}") })
    } else if path.starts_with("/renderer/History/") {
        Some("history".into())
    } else if path.starts_with("/renderer/Bookmarks/") {
        Some("bookmarks".into())
    } else {
        None
    }
}

pub struct App {
    pub proxy: Proxy,
    pub ctx: WebContext,
    pub private_ctx: WebContext,
    pub windows: BTreeMap<u32, BrowserWindow>,
    pub next_window: u32,
    pub state: State,
    pub smoke: bool,
    pub pending_urls: Vec<(u32, String)>,
    pub seq: u64,
    /// Feature-area state (features/mod.rs).
    pub ext: crate::features::Ext,
    /// Maps a Space id to its WebView2 profile name (set by the session area);
    /// `None` everywhere means every Space shares the default profile.
    pub space_profile: Option<Box<dyn Fn(&str) -> Option<String>>>,
    /// IPC replies a handler deferred (`ipc::deferred`), by id.
    pub deferred: std::collections::HashMap<u64, ipc::Responder>,
}

impl App {
    pub fn new(proxy: EventLoopProxy<UserEvent>, state: State, smoke: bool) -> App {
        let wv_dir = state.data_dir.join("WebView2");
        App {
            proxy: Arc::new(Mutex::new(proxy)),
            ctx: WebContext::new(Some(wv_dir.clone())),
            private_ctx: WebContext::new(Some(wv_dir)),
            windows: BTreeMap::new(),
            next_window: 1,
            state,
            smoke,
            pending_urls: Vec::new(),
            seq: 0,
            ext: Default::default(),
            space_profile: None,
            deferred: Default::default(),
        }
    }

    /// Answer a deferred IPC call (no-op when it was a `send`, or answered).
    pub fn answer(&mut self, id: u64, value: Value) {
        if let Some(r) = self.deferred.remove(&id) {
            ipc::finish(r.0, Ok(value));
        }
    }

    pub fn build_view_pub(
        ctx: &mut WebContext,
        proxy: &Proxy,
        win: &tao::window::Window,
        key: &ViewKey,
        url: &str,
        bounds: Bounds,
        o: &ViewOpts,
    ) -> wry::Result<WebView> {
        Self::build_view(ctx, proxy, win, key, url, bounds, o)
    }

    fn build_view(
        ctx: &mut WebContext,
        proxy: &Proxy,
        win: &tao::window::Window,
        key: &ViewKey,
        url: &str,
        bounds: Bounds,
        o: &ViewOpts,
    ) -> wry::Result<WebView> {
        let id = key.encode();
        let mut b = WebViewBuilder::new_with_web_context(ctx)
            .with_id(&id)
            .with_bounds(bounds.rect())
            .with_visible(o.visible)
            .with_devtools(true)
            .with_transparent(o.transparent)
            .with_incognito(o.private)
            .with_default_context_menus(o.page)
            // One environment per data folder: every view must agree.
            .with_browser_extensions_enabled(true)
            .with_custom_protocol("northstar".into(), |_id, req| assets::serve(req))
            .with_asynchronous_custom_protocol("nsipc".into(), ipc::handler(proxy.lock().unwrap().clone()));
        for s in bridge::scripts(o.preload, o.chrome) {
            b = b.with_initialization_script(s);
        }
        {
            let (p, k) = (proxy.clone(), key.clone());
            b = b.with_document_title_changed_handler(move |t| post(&p, UserEvent::Title(k.clone(), t)));
        }
        {
            let (p, k) = (proxy.clone(), key.clone());
            b = b.with_on_page_load_handler(move |ev, url| {
                let e = match ev {
                    wry::PageLoadEvent::Started => UserEvent::LoadStarted(k.clone(), url),
                    wry::PageLoadEvent::Finished => UserEvent::LoadFinished(k.clone(), url),
                };
                post(&p, e);
            });
        }
        {
            let (p, k) = (proxy.clone(), key.clone());
            b = b.with_new_window_req_handler(move |url, _features| {
                post(&p, UserEvent::NewWindow(k.clone(), url));
                wry::NewWindowResponse::Deny
            });
        }
        {
            let (p, k) = (proxy.clone(), key.clone());
            b = b.with_download_started_handler(move |url, path| {
                post(&p, UserEvent::Download(k.clone(), url, path.clone()));
                true
            });
            let (p, k) = (proxy.clone(), key.clone());
            b = b.with_download_completed_handler(move |url, path, ok| {
                post(&p, UserEvent::DownloadDone(k.clone(), url, path, ok));
            });
        }
        let b = match &o.profile {
            Some(p) if !o.private => b.with_profile_name(p.as_str()),
            _ => b,
        };
        let b = if url.is_empty() { b } else { b.with_url(url) };
        let view = b.build_as_child(win)?;
        if o.page || o.chrome {
            // The glance preview also takes Esc (close) and Ctrl+Enter (expand).
            let glance = matches!(key, ViewKey::Overlay(_, n) if n == crate::overlays::GLANCE);
            let keys = move |c: &crate::event::Chord| shortcuts::action_for(c).is_some() || (glance && crate::features::reading::is_glance_key(c));
            if let Err(e) = wv2::attach_keys(&view, key.clone(), proxy.clone(), keys) {
                log::warn!("keys: {e}");
            }
        }
        if o.page {
            if let Err(e) = wv2::attach_page(&view, key.clone(), proxy.clone()) {
                log::warn!("page events: {e}");
            }
            let ui = o.profile.as_deref() == Some(UI_PROFILE);
            if let Err(e) = wv2::attach_internal_guard(&view, key.clone(), ui, proxy.clone()) {
                log::warn!("internal-page guard: {e}");
            }
        }
        Ok(view)
    }

    // ── Windows ──────────────────────────────────────────────────────────────

    pub fn open_window(&mut self, target: &Target, private: bool) -> Option<u32> {
        let id = self.next_window;
        self.next_window += 1;
        let title = if private { "Northstar (Private)" } else { "Northstar" };
        let window = match WindowBuilder::new()
            .with_title(title)
            .with_decorations(false)
            .with_inner_size(tao::dpi::LogicalSize::new(1280.0, 820.0))
            .with_min_inner_size(tao::dpi::LogicalSize::new(800.0, 600.0))
            .with_window_icon(window_icon())
            .build(target)
        {
            Ok(w) => w,
            Err(e) => {
                log::error!("window: {e}");
                return None;
            }
        };
        let size = window.inner_size().to_logical::<f64>(window.scale_factor());
        let key = ViewKey::Chrome(id);
        let chrome = Self::build_view(
            &mut self.ctx,
            &self.proxy,
            &window,
            &key,
            &assets::url("renderer/Browser/index.html"),
            Bounds { x: 0.0, y: 0.0, w: size.width, h: size.height },
            &ViewOpts { preload: "preload.js", chrome: true, transparent: false, private, visible: true, page: false, profile: Some(UI_PROFILE.into()) },
        );
        let chrome = match chrome {
            Ok(c) => c,
            Err(e) => {
                log::error!("chrome view: {e}");
                return None;
            }
        };
        let layout = Layout {
            top_strip: self.state.get("tabBarSide").as_str() == Some("top"),
            sidebar_width: self.state.get("sidebarWidth").as_f64().unwrap_or(256.0),
            compact: false,
            peek: false,
            chrome_extra_h: 0.0,
            side_panel_w: 0.0,
            html_fullscreen: false,
        };
        self.windows.insert(
            id,
            BrowserWindow {
                id,
                window,
                chrome,
                chrome_ready: false,
                tabs: BTreeMap::new(),
                order: Vec::new(),
                visual: Vec::new(),
                active: None,
                next_tab: 1,
                workspace: "1".into(),
                private,
                layout,
                overlays: Default::default(),
                closed: Vec::new(),
                split: None,
                folders: Vec::new(),
                related_anchor: None,
                zoom: Default::default(),
            },
        );
        crate::features::on_view_created(self, &ViewKey::Chrome(id));
        Some(id)
    }

    /// The chrome finished loading: give the window its first tab.
    pub fn chrome_ready(&mut self, target: &Target, w: u32) {
        let Some(win) = self.windows.get_mut(&w) else { return };
        if win.chrome_ready {
            return;
        }
        win.chrome_ready = true;
        if win.private {
            win.emit("set-private-window", &[json!(true)]);
        }
        crate::features::on_window_ready(self, target, w);
        let pending: Vec<String> = self.pending_urls.iter().filter(|(pw, _)| *pw == w).map(|(_, u)| u.clone()).collect();
        self.pending_urls.retain(|(pw, _)| *pw != w);
        let has_tabs = !self.windows.get(&w).map(|x| x.tabs.is_empty()).unwrap_or(true);
        if pending.is_empty() && !has_tabs {
            self.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
        }
        for u in pending {
            self.create_tab(w, &u, TabOpts { active: true, ..Default::default() });
        }
    }

    // ── Tabs ─────────────────────────────────────────────────────────────────

    pub fn create_tab(&mut self, w: u32, target: &str, o: TabOpts) -> Option<u32> {
        let (url, preload) = self.resolve_target(target);
        let win = self.windows.get_mut(&w)?;
        let idx = win.next_tab;
        win.next_tab += 1;
        let ws = o.workspace.clone().unwrap_or_else(|| win.workspace.clone());
        let private = win.private || o.private;
        let pos = match o.after {
            Some(a) => win.order.iter().position(|i| *i == a).map(|p| p + 1).unwrap_or(win.order.len()),
            None if o.opener.is_some() => win.insert_position(o.opener),
            None => win.order.len(),
        };
        let bounds = win.page_bounds();
        let key = ViewKey::Tab(w, idx);
        // A lazy tab (session restore) has no view until it is first shown.
        let view = if o.lazy && !o.active {
            None
        } else {
            let ctx = if private { &mut self.private_ctx } else { &mut self.ctx };
            let profile = if assets::is_internal(&url) {
                Some(UI_PROFILE.to_string())
            } else {
                o.profile.clone().or_else(|| self.space_profile.as_ref().and_then(|f| f(&ws)))
            };
            let built = Self::build_view(
                ctx,
                &self.proxy,
                &win.window,
                &key,
                &url,
                bounds,
                &ViewOpts { preload, chrome: false, transparent: false, private, visible: false, page: true, profile },
            );
            match built {
                Ok(v) => {
                    if let Err(e) = crate::netfilter::attach(&v, self.state.shield.clone()) {
                        log::warn!("netfilter: {e}");
                    }
                    Some(v)
                }
                Err(e) => {
                    log::error!("tab view: {e}");
                    return None;
                }
            }
        };
        let mut tab = Tab::new(&token_or(target, &url), &ws, private);
        if let Some(t) = &o.title {
            tab.title = t.clone();
        }
        tab.view = view;
        tab.preload = preload;
        tab.opener = o.opener;
        tab.container = o.container.clone();
        tab.profile = o.profile.clone();
        tab.ui = tab.view.is_some() && assets::is_internal(&url);
        tab.folder = o.folder.clone();
        tab.loading = !url.is_empty() && tab.view.is_some();
        win.tabs.insert(idx, tab);
        let created = ViewKey::Tab(w, idx);
        win.order.insert(pos.min(win.order.len()), idx);
        if o.opener.is_some() {
            win.related_anchor = Some(idx);
        }
        let after = if pos == 0 { json!(-1) } else { win.order.get(pos.wrapping_sub(1)).map(|v| json!(v)).unwrap_or(Value::Null) };
        let (durl, title) = win.display(idx);
        win.emit(
            "tab-created",
            &[json!({
                "index": idx, "title": title, "url": durl, "totalTabs": win.tabs.len(),
                "afterIndex": if o.after.is_some() || o.opener.is_some() { after } else { Value::Null },
                "active": o.active, "private": private, "container": null, "containerColor": null,
                "containerMeta": null, "workspace": ws,
            })],
        );
        if self.windows.get(&w).and_then(|x| x.tabs.get(&idx)).map(|t| t.view.is_some()).unwrap_or(false) {
            crate::features::on_view_created(self, &created);
        }
        if o.folder.is_some() {
            self.emit_folders(w);
        }
        if o.active {
            self.activate(w, idx);
        }
        self.windows.get(&w)?.raise_overlays();
        Some(idx)
    }

    /// After any command: if the active tab is still lazy, build and show it.
    pub fn ensure_active_view(&mut self, w: u32) {
        let lazy = self.windows.get(&w).and_then(|x| x.active.filter(|a| x.tabs.get(a).map(|t| t.view.is_none()).unwrap_or(false)));
        if let Some(a) = lazy {
            self.activate(w, a);
        }
    }

    /// Show a tab, building its view first if it is still lazy.
    pub fn activate(&mut self, w: u32, idx: u32) -> bool {
        let lazy = self.windows.get(&w).and_then(|x| x.tabs.get(&idx)).filter(|t| t.view.is_none()).map(|t| t.url.clone());
        if let Some(target) = lazy {
            let (url, preload) = self.resolve_target(&target);
            self.rebuild_tab_view(w, idx, &url, preload);
            if let Some(t) = self.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&idx)) {
                t.loading = !url.is_empty();
            }
        }
        self.windows.get_mut(&w).map(|win| win.show_tab(idx)).unwrap_or(false)
    }

    /// A typed/clicked target → (URL to load, preload).
    pub fn resolve_target(&mut self, target: &str) -> (String, &'static str) {
        let t = target.trim();
        if t == "newtab" || t.is_empty() {
            return (String::new(), "preload.js");
        }
        if let Some(u) = t.strip_prefix("northstar://").and_then(internal_url).or_else(|| internal_url(t)) {
            let p = bridge::preload_for_page(&u);
            return (u, p);
        }
        let url = self.state.resolve_input(t);
        let p = bridge::preload_for_page(&url);
        (url, p)
    }

    pub fn load_in_tab(&mut self, w: u32, idx: u32, target: &str) {
        let (url, preload) = self.resolve_target(target);
        let needs_rebuild = self
            .windows
            .get(&w)
            .and_then(|win| win.tabs.get(&idx))
            .map(|t| t.preload != preload || t.view.is_none() || t.ui != assets::is_internal(&url))
            .unwrap_or(false);
        if needs_rebuild {
            self.rebuild_tab_view(w, idx, &url, preload);
        } else if let Some(v) = self.windows.get(&w).and_then(|win| win.tabs.get(&idx)).and_then(|t| t.view.as_ref()) {
            wv2::allow_internal_once(&ViewKey::Tab(w, idx), &url);
            if let Err(e) = v.load_url(&url) {
                log::warn!("load {url}: {e}");
            }
        }
        if let Some(win) = self.windows.get_mut(&w) {
            if let Some(t) = win.tabs.get_mut(&idx) {
                t.url = token_or(target, &url);
                t.title.clear();
                t.loading = true;
            }
            win.send_tab_update(idx);
            win.send_loading(idx);
        }
    }

    /// A view's preload is fixed at creation, so a page that needs another
    /// one (Settings) gets a fresh view in the same slot.
    pub fn rebuild_tab_view(&mut self, w: u32, idx: u32, url: &str, preload: &'static str) {
        let Some(win) = self.windows.get_mut(&w) else { return };
        let private = win.tabs.get(&idx).map(|t| t.private).unwrap_or(false);
        let visible = win.active == Some(idx);
        let bounds = win.page_bounds();
        let ws = win.tabs.get(&idx).map(|t| t.workspace.clone()).unwrap_or_default();
        let own = win.tabs.get(&idx).and_then(|t| t.profile.clone());
        let ui = assets::is_internal(url);
        let profile = if ui { Some(UI_PROFILE.to_string()) } else { own.or_else(|| self.space_profile.as_ref().and_then(|f| f(&ws))) };
        let ctx = if private { &mut self.private_ctx } else { &mut self.ctx };
        let built = Self::build_view(
            ctx,
            &self.proxy,
            &win.window,
            &ViewKey::Tab(w, idx),
            url,
            bounds,
            &ViewOpts { preload, chrome: false, transparent: false, private, visible, page: true, profile },
        );
        match built {
            Ok(v) => {
                if let Err(e) = crate::netfilter::attach(&v, self.state.shield.clone()) {
                    log::warn!("netfilter: {e}");
                }
                if let Some(t) = win.tabs.get_mut(&idx) {
                    t.view = Some(v);
                    t.preload = preload;
                    t.ui = ui;
                }
                win.relayout();
                win.raise_overlays();
                crate::features::on_view_created(self, &ViewKey::Tab(w, idx));
            }
            Err(e) => log::error!("rebuild tab view: {e}"),
        }
    }

    pub fn emit_folders(&self, w: u32) {
        let Some(win) = self.windows.get(&w) else { return };
        win.emit("folders-changed", &[self.folders_payload(w)]);
    }

    pub fn folders_payload(&self, w: u32) -> Value {
        let Some(win) = self.windows.get(&w) else { return json!({"folders": [], "assignments": []}) };
        let folders: Vec<Value> = win
            .folders
            .iter()
            .filter(|f| f["workspace"].as_str().unwrap_or("1") == win.workspace)
            .cloned()
            .collect();
        let ids: Vec<&str> = folders.iter().filter_map(|f| f["id"].as_str()).collect();
        let assignments: Vec<Value> = win
            .tabs
            .iter()
            .filter_map(|(i, t)| t.folder.as_deref().filter(|f| ids.contains(f)).map(|f| json!([i, f])))
            .collect();
        json!({"folders": folders, "assignments": assignments})
    }

    // ── Page events ──────────────────────────────────────────────────────────

    pub fn on_page_event(&mut self, target: &Target, ev: UserEvent) {
        match ev {
            UserEvent::Title(ViewKey::Tab(w, i), title) => self.with_tab(w, i, |t| t.title = title, |win| win.send_tab_update(i)),
            UserEvent::Title(..) => {}
            UserEvent::LoadStarted(ViewKey::Tab(w, i), _) => self.with_tab(w, i, |t| t.loading = true, |win| win.send_loading(i)),
            UserEvent::LoadFinished(ViewKey::Tab(w, i), _) => self.with_tab(w, i, |t| t.loading = false, |win| win.send_loading(i)),
            UserEvent::LoadFinished(ViewKey::Chrome(w), _) => self.chrome_ready(target, w),
            UserEvent::LoadFinished(ViewKey::Overlay(w, n), _) => self.overlay_loaded(w, &n),
            UserEvent::LoadStarted(..) => {}
            UserEvent::Source(ViewKey::Tab(w, i), url) => {
                // Reader view keeps showing the page it was made from.
                let shown = crate::features::reading::shown_url(self, w, i, &url)
                    .or_else(|| token_for(&url))
                    .unwrap_or_else(|| if url == "about:blank" { "newtab".into() } else { url.clone() });
                self.with_tab(
                    w,
                    i,
                    |t| {
                        if t.url != shown {
                            t.favicon = None;
                        }
                        t.url = shown;
                    },
                    |win| win.send_tab_update(i),
                );
            }
            UserEvent::History(ViewKey::Tab(w, i), b, f) => {
                // The tab's own history tree decides, when it has one.
                let (b, f) = crate::features::nav::state(self, w, i).unwrap_or((b, f));
                self.with_tab(
                    w,
                    i,
                    |t| {
                        t.can_back = b;
                        t.can_forward = f;
                    },
                    |win| win.send_nav_state(i),
                )
            }
            UserEvent::Favicon(ViewKey::Tab(w, i), data) => self.with_tab(w, i, |t| t.favicon = Some(data), |win| win.send_tab_update(i)),
            UserEvent::Audio(ViewKey::Tab(w, i), on) => self.with_tab(w, i, |t| t.audible = on, |win| win.send_media(i)),
            UserEvent::Fullscreen(ViewKey::Tab(w, _), on) => {
                if let Some(win) = self.windows.get_mut(&w) {
                    win.layout.html_fullscreen = on;
                    win.window.set_fullscreen(on.then_some(tao::window::Fullscreen::Borderless(None)));
                    win.relayout();
                }
            }
            UserEvent::NewWindow(from, url) => {
                let w = from.window();
                // A link opened from a glance lands after the tab it hovers over.
                let opener = match &from {
                    ViewKey::Tab(_, i) => Some(*i),
                    ViewKey::Overlay(_, n) if n == crate::overlays::GLANCE => self.windows.get(&w).and_then(|x| x.active),
                    _ => None,
                };
                self.create_tab(w, &url, TabOpts { active: true, opener, ..Default::default() });
            }
            UserEvent::ProcessFailed(ViewKey::Tab(w, i)) => {
                if let Some(win) = self.windows.get(&w) {
                    win.emit("tab-crashed", &[json!({"index": i})]);
                }
            }
            UserEvent::Shortcut(from, chord) => {
                if let Some(action) = shortcuts::action_for(&chord) {
                    crate::handlers::run_action(self, target, from.window(), action);
                }
            }
            // The panels area tracks downloads itself (features/panels) and
            // emits `downloads-changed` with full records; these only log.
            UserEvent::Download(_, url, path) => log::debug!("download started {url} → {}", path.display()),
            UserEvent::DownloadDone(_, url, _, ok) => log::debug!("download finished {url} ok={ok}"),
            _ => {}
        }
    }

    fn with_tab(&mut self, w: u32, i: u32, f: impl FnOnce(&mut Tab), then: impl FnOnce(&BrowserWindow)) {
        if let Some(win) = self.windows.get_mut(&w) {
            if let Some(t) = win.tabs.get_mut(&i) {
                f(t);
                then(win);
            }
        }
    }
}

#[derive(Default, Clone)]
pub struct TabOpts {
    pub active: bool,
    pub after: Option<u32>,
    pub opener: Option<u32>,
    pub workspace: Option<String>,
    pub folder: Option<String>,
    pub private: bool,
    /// Don't build the view until the tab is first shown.
    pub lazy: bool,
    /// Title to show before the page reports one (restored tabs).
    pub title: Option<String>,
    /// A container to open in, and the WebView2 profile of its cookie jar.
    pub container: Option<String>,
    pub profile: Option<String>,
}

fn token_or(target: &str, url: &str) -> String {
    let t = target.trim().trim_start_matches("northstar://");
    if t == "newtab" || t.is_empty() {
        return "newtab".into();
    }
    if internal_url(t).is_some() {
        return t.to_string();
    }
    url.to_string()
}

/// The app icon (logo-win.png in the source tree, icons/icon.png when packaged).
fn window_icon() -> Option<tao::window::Icon> {
    let root = assets::root();
    let path = [root.join("logo-win.png"), root.join("icons/icon.png")].into_iter().find(|p| p.is_file())?;
    let dec = png::Decoder::new(std::io::BufReader::new(std::fs::File::open(path).ok()?));
    let mut reader = dec.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let rgba: Vec<u8> = match info.color_type {
        png::ColorType::Rgba => buf[..info.buffer_size()].to_vec(),
        png::ColorType::Rgb => buf[..info.buffer_size()].chunks(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
        _ => return None,
    };
    tao::window::Icon::from_rgba(rgba, info.width, info.height).ok()
}

pub fn post(proxy: &Proxy, ev: UserEvent) {
    let p = proxy.lock().unwrap_or_else(|e| e.into_inner());
    if let Err(e) = p.send_event(ev) {
        log::debug!("event loop gone: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tokens_round_trip() {
        for t in ["home", "history", "bookmarks", "settings", "settings/privacy"] {
            assert_eq!(token_for(&internal_url(t).unwrap()).as_deref(), Some(t));
        }
        assert_eq!(token_for("https://example.com/"), None);
        assert_eq!(token_or("northstar://settings/about", "x"), "settings/about");
        assert_eq!(token_or("example.com", "https://example.com"), "https://example.com");
    }
}
