//! Views: making one (once its profile is ready), destroying it, and the
//! lookups the watchdog and the native page windows use.

use super::*;

wrap_browser_view_delegate! {
    pub(crate) struct Alloy {}

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn browser_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }

        /// A page popup is Alloy style too (a popup must match its opener).
        /// DevTools keeps CEF's own window.
        fn delegate_for_popup_browser_view(&self, _browser_view: Option<&mut BrowserView>, _settings: Option<&BrowserSettings>, _client: Option<&mut Client>, is_devtools: i32) -> Option<BrowserViewDelegate> {
            (is_devtools == 0).then(Alloy::new)
        }

        fn on_popup_browser_view_created(&self, browser_view: Option<&mut BrowserView>, popup_browser_view: Option<&mut BrowserView>, is_devtools: i32) -> i32 {
            match popup_browser_view {
                Some(v) if is_devtools == 0 => crate::webpopup::created(browser_view, v) as i32,
                _ => 0,
            }
        }
    }
}

/// The scripts a view's pages run, main frame and every frame (the
/// opener's, for a page popup).
pub(crate) fn script_of(id: ViewId) -> Option<(String, String)> {
    VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.script.clone(), r.frame_script.clone()))).or_else(|| crate::webpopup::script_of(id))
}

/// What a browser's renderer is given at creation: its scripts and, for an
/// internal page, its trust key.
pub(super) fn put_scripts(d: &mut DictionaryValue, script: &str, frame_script: &str) {
    d.set_string(Some(&s("ns_script")), Some(&s(script)));
    d.set_string(Some(&s("ns_frame_script")), Some(&s(frame_script)));
}

/// Make a view in window `win`. On a profile not ready yet it is made once
/// the profile is; commands given meanwhile wait for it.
pub fn create_view(win: WinId, o: ViewOpts) -> Option<ViewId> {
    let id = ViewId(NEXT_VIEW.with(|n| n.replace(n.get() + 1)));
    let script = format!("{}\n;\n{}", crate::cef_app::shared().bridge, o.preload);
    let ctx = context_for(o.profile.as_deref(), o.private);
    if o.profile.is_some() && ctx.is_none() {
        log::error!("engine: no request context for profile {:?}", o.profile);
    }
    let spec = Spec { url: o.url.clone(), background: o.background, script: script.clone(), frame_script: o.frame_script.clone(), ctx: ctx.as_ref().map(|c| c.1.clone()) };
    VIEWS.with(|v| {
        v.borrow_mut().insert(
            id,
            ViewRec {
                win,
                view: None,
                spec: Some(spec),
                placement: o.placement,
                popup: None,
                activatable: o.activatable,
                holder: None,
                clip: None,
                browser: None,
                bounds: Rect::default(),
                visible: o.visible,
                radius: 0.0,
                child: None,
                region: None,
                script,
                frame_script: o.frame_script,
                title: String::new(),
                _devtools: None,
                queued: Vec::new(),
            },
        )
    });
    match ctx {
        Some((key, _, false)) => {
            CONTEXTS.with(|c| {
                if let Some(x) = c.borrow_mut().get_mut(&key) {
                    x.waiting.push(id);
                }
            });
            Some(id)
        }
        _ => {
            if build(id) {
                Some(id)
            } else {
                VIEWS.with(|v| v.borrow_mut().remove(&id));
                None
            }
        }
    }
}

/// Make view `id`'s browser view and place it in its window.
pub(super) fn build(id: ViewId) -> bool {
    let Some((win, placement, spec)) = VIEWS.with(|v| v.borrow_mut().get_mut(&id).and_then(|r| r.spec.take().map(|s| (r.win, r.placement, s)))) else {
        return false;
    };
    let mut client = Handlers::new(id, win);
    let settings = BrowserSettings { background_color: spec.background, ..Default::default() };
    let mut extra = dictionary_value_create();
    if let Some(d) = extra.as_mut() {
        put_scripts(d, &spec.script, &spec.frame_script);
        if crate::is_internal(&spec.url) {
            let key = crate::scheme::new_trust_key();
            d.set_string(Some(&s("ns_trust")), Some(&s(&key)));
            crate::scheme::trust_keys().lock().unwrap_or_else(|e| e.into_inner()).insert(id, key);
        }
    }
    let mut ctx = spec.ctx;
    #[cfg(windows)]
    if placement == Placement::Page {
        let Some(parent) = native_handle(win) else { return false };
        if crate::osr::enabled() {
            // Off-screen: the host window exists at once (the browser later).
            let Some(child) = crate::osr::create(id, parent, &mut client, &spec.url, &settings, extra.as_mut(), ctx.as_mut()) else { return false };
            VIEWS.with(|v| {
                if let Some(r) = v.borrow_mut().get_mut(&id) {
                    r.child = Some(child);
                }
            });
            place_native(id);
            return true;
        }
        if !crate::native::create(parent, &mut client, &spec.url, &settings, extra.as_mut(), ctx.as_mut()) {
            log::error!("engine: the page browser was not made");
            return false;
        }
        return true;
    }
    let mut delegate = Alloy::new();
    let Some(view) = browser_view_create(Some(&mut client), Some(&s(&spec.url)), Some(&settings), extra.as_mut(), ctx.as_mut(), Some(&mut delegate)) else {
        log::error!("engine: the browser view was not made");
        return false;
    };
    // Record it first: the browser is created as soon as the view joins a
    // window, and its creation callback looks for the record.
    let (bounds, visible) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id).expect("view record");
        r.view = Some(view.clone());
        (r.bounds, r.visible)
    });
    let mut as_view = View::from(&view);
    // No registry borrow is held while CEF runs callbacks.
    let Some((window, panel)) = WINDOWS.with(|w| w.borrow().get(&win).map(|r| (r.window.clone(), r.page.as_ref().map(|(p, _)| p.clone())))) else {
        return false;
    };
    match placement {
        Placement::Chrome => window.add_child_view(Some(&mut as_view)),
        Placement::Page => {
            if let Some(p) = panel {
                p.add_child_view(Some(&mut as_view));
            }
        }
        Placement::Overlay => {
            // An overlay is a popup window of its own (crate::popup): a real
            // native window, so the OS rounds it and gives it a shadow, and it
            // may reach past the browser window's edge. Windowed browsers draw
            // opaque, so it shows only its card: the browser keeps its full
            // size inside a panel cut to the card (set_clip).
            let mut hd = Holder::new();
            let Some(holder) = panel_create(Some(&mut hd)) else {
                log::error!("engine: no holder panel for an overlay");
                return false;
            };
            holder.add_child_view(Some(&mut as_view));
            VIEWS.with(|v| {
                if let Some(r) = v.borrow_mut().get_mut(&id) {
                    r.holder = Some(holder.clone());
                }
            });
            let activatable = VIEWS.with(|v| v.borrow().get(&id).map(|r| r.activatable).unwrap_or(true));
            let popup = crate::popup::create(window.clone(), holder, activatable);
            if popup.is_none() {
                log::error!("engine: the overlay's popup window was not made");
            }
            VIEWS.with(|v| {
                if let Some(r) = v.borrow_mut().get_mut(&id) {
                    r.popup = popup;
                }
            });
            name_window(id);
        }
    }
    set_bounds(id, bounds);
    set_visible(id, visible);
    true
}

pub fn destroy_view(id: ViewId) {
    let Some(rec) = VIEWS.with(|v| v.borrow_mut().remove(&id)) else { return };
    if rec.browser.is_some() {
        CLOSING_IN.with(|c| c.borrow_mut().insert(id, rec.win));
    }
    log::debug!("engine: destroy view {}", id.0);
    crate::page::forget_view(id);
    // A dialog still open would hold the browser mid-close.
    crate::page::drop_dialogs(id);
    crate::page::drop_auths(id);
    crate::watchdog::reset(id);
    FOCUSED.with(|f| f.borrow_mut().remove(&id));
    // A browser in a Views layout closes by leaving it: once the view is out
    // of the window and nothing holds it, CEF destroys the browser (no
    // DoClose). CloseBrowser would instead close whatever widget holds it —
    // for a tab, the shared page layer with every other tab in it.
    match rec.placement {
        Placement::Overlay => {
            if let Some(p) = &rec.popup {
                // Hidden first: a window closes only once its browsers have,
                // and this one's browser goes by leaving the window (below),
                // so the empty window must not stay on screen meanwhile.
                p.hide();
                if let Some(h) = &rec.holder {
                    p.remove_child_view(Some(&mut View::from(h)));
                }
                crate::popup::forget(p);
                p.close();
            }
        }
        Placement::Page => {
            #[cfg(windows)]
            match (rec.child, &rec.browser) {
                (Some(h), Some(b)) if is_windowless(b) => crate::osr::close(b, h),
                (Some(h), Some(b)) => crate::native::close(b, h),
                // An off-screen page whose browser is still coming: hidden
                // now, gone with the browser when it arrives.
                (Some(_), None) => crate::osr::abandon(id),
                _ => {}
            }
            let panel = WINDOWS.with(|w| w.borrow().get(&rec.win).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
            if let (Some(p), Some(v)) = (panel, &rec.view) {
                p.remove_child_view(Some(&mut View::from(v)));
            }
            relayout_page(rec.win);
        }
        Placement::Chrome => {
            let w = WINDOWS.with(|w| w.borrow().get(&rec.win).map(|r| r.window.clone()));
            if let (Some(w), Some(v)) = (w, &rec.view) {
                w.remove_child_view(Some(&mut View::from(v)));
            }
        }
    }
    if let Some(b) = &rec.browser {
        crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
    }
    crate::scheme::trust_keys().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    drop(rec);
}

/// Every page view on screen whose browser exists (what the watchdog
/// pings), except one being inspected: it may be paused in the debugger.
pub(crate) fn visible_pages() -> Vec<ViewId> {
    VIEWS.with(|v| {
        v.borrow()
            .iter()
            .filter(|(_, r)| r.placement == Placement::Page && r.visible)
            .filter(|(_, r)| r.browser.as_ref().and_then(|b| b.host()).map(|h| h.has_dev_tools() == 0).unwrap_or(false))
            // An extension's own page never answers DevTools calls: a ping
            // would read as a hang.
            .filter(|(_, r)| {
                r.browser.as_ref().and_then(|b| b.main_frame()).map(|f| !CefString::from(&f.url()).to_string().starts_with("chrome-extension:")).unwrap_or(true)
            })
            .map(|(id, _)| *id)
            .collect()
    })
}

/// Which of `pages` window `h` belongs to (the page's own window or one
/// inside it).
#[cfg(windows)]
pub(crate) fn page_at_hwnd(pages: &[ViewId], h: usize) -> Option<ViewId> {
    use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::IsChild};
    pages.iter().copied().find(|v| {
        // SAFETY: IsChild only reads; either window may be gone (then false).
        VIEWS.with(|x| x.borrow().get(v).and_then(|r| r.child)).is_some_and(|top| top == h || unsafe { IsChild(HWND(top as _), HWND(h as _)) }.as_bool())
    })
}

/// Click at (`x`, `y`) of `view`'s page as the user would (input the hang
/// watch waits on). False when the view has no page.
pub fn click(view: ViewId, x: i32, y: i32) -> bool {
    let Some(h) = browser_of(view).and_then(|b| b.host()) else { return false };
    let e = MouseEvent { x, y, modifiers: 0 };
    h.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 0, 1);
    h.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 1, 1);
    crate::watchdog::input(view);
    true
}
