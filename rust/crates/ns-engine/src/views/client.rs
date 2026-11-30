//! The CEF client each view's browser gets, and its per-view handlers
//! (display, load, life span, keyboard, focus, drag).

use super::*;

wrap_display_handler! {
    struct Display {
        id: ViewId,
    }

    impl DisplayHandler {
        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            // A page popup's title bar shows its origin, never the page's own title.
            if crate::webpopup::is_popup(self.id) {
                crate::webpopup::titled(self.id, &title.map(CefString::to_string).unwrap_or_default());
                return;
            }
            crate::emit(Event::Title(self.id, title.map(CefString::to_string).unwrap_or_default()));
        }

        fn on_address_change(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, url: Option<&CefString>) {
            if frame.map(|f| f.is_main() != 0).unwrap_or(false) {
                let url = url.map(CefString::to_string).unwrap_or_default();
                if crate::webpopup::is_popup(self.id) {
                    crate::webpopup::retitle(self.id, &url);
                    return;
                }
                crate::emit(Event::Url(self.id, url));
            }
        }

        fn on_favicon_urlchange(&self, _browser: Option<&mut Browser>, icon_urls: Option<&mut CefStringList>) {
            // Taken, not cloned: the crate's clone of a borrowed list reads as
            // empty, which left every tab without its icon.
            let list: Vec<String> = icon_urls.map(|l| std::mem::take(l).into_iter().collect()).unwrap_or_default();
            crate::emit(Event::Favicon(self.id, list));
        }

        fn on_fullscreen_mode_change(&self, _browser: Option<&mut Browser>, fullscreen: i32) {
            crate::emit(Event::Fullscreen(self.id, fullscreen != 0));
        }

        fn on_media_access_change(&self, _browser: Option<&mut Browser>, has_video_access: i32, has_audio_access: i32) {
            crate::emit(Event::MediaAccess { view: self.id, video: has_video_access != 0, audio: has_audio_access != 0 });
        }

        fn on_cursor_change(&self, _browser: Option<&mut Browser>, cursor: sys::HCURSOR, _type_: CursorType, _custom: Option<&CursorInfo>) -> i32 {
            // An off-screen page has no window for CEF to set it on.
            #[cfg(windows)]
            return (crate::osr::is_osr(self.id) && crate::osr::set_cursor(self.id, cursor as isize)) as i32;
            #[cfg(not(windows))]
            0
        }

        fn on_tooltip(&self, _browser: Option<&mut Browser>, text: Option<&mut CefString>) -> i32 {
            #[cfg(windows)]
            if crate::osr::is_osr(self.id) {
                return crate::osr::tooltip(self.id, &text.map(|t| t.to_string()).unwrap_or_default()) as i32;
            }
            let _ = text;
            0
        }

        fn on_console_message(&self, _browser: Option<&mut Browser>, level: LogSeverity, message: Option<&CefString>, source: Option<&CefString>, line: i32) -> i32 {
            let msg = message.map(CefString::to_string).unwrap_or_default();
            let src = source.map(CefString::to_string).unwrap_or_default();
            if *level.as_ref() as i32 >= sys::cef_log_severity_t::LOGSEVERITY_ERROR as i32 {
                log::warn!("console[{}] {msg} ({src}:{line})", self.id.0);
            } else {
                log::debug!("console[{}] {msg} ({src}:{line})", self.id.0);
            }
            0
        }
    }
}

wrap_load_handler! {
    struct Loads {
        id: ViewId,
    }

    impl LoadHandler {
        fn on_loading_state_change(&self, _browser: Option<&mut Browser>, is_loading: i32, can_go_back: i32, can_go_forward: i32) {
            if is_loading != 0 {
                crate::watchdog::reset(self.id);
            }
            crate::emit(Event::Loading { view: self.id, loading: is_loading != 0, can_back: can_go_back != 0, can_forward: can_go_forward != 0 });
        }

        fn on_load_end(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, http_status_code: i32) {
            let Some(f) = frame else { return };
            if f.is_main() != 0 {
                crate::emit(Event::LoadEnd(self.id, CefString::from(&f.url()).to_string(), http_status_code));
            }
        }

        fn on_load_error(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, error_code: Errorcode, error_text: Option<&CefString>, failed_url: Option<&CefString>) {
            if !frame.map(|f| f.is_main() != 0).unwrap_or(false) {
                return;
            }
            let error = error_text.map(CefString::to_string).unwrap_or_default();
            let error = error.strip_prefix("net::").unwrap_or(&error).to_string();
            let url = failed_url.map(CefString::to_string).unwrap_or_default();
            crate::emit(Event::LoadError { view: self.id, code: *error_code.as_ref() as i32, error, url });
        }
    }
}

wrap_life_span_handler! {
    struct Life {
        id: ViewId,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(b) = browser else { return };
            LIVE.with(|l| l.set(l.get() + 1));
            crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).insert(b.identifier(), self.id);
            #[cfg(windows)]
            let native = VIEWS.with(|v| v.borrow().get(&self.id).map(|r| r.placement == Placement::Page && r.view.is_none()));
            #[cfg(windows)]
            match native {
                // Off-screen: its window is the engine's own, made with it.
                Some(true) if is_windowless(b) => crate::osr::created(self.id, b),
                Some(true) => {
                    let h = crate::native::browser_hwnd(b);
                    VIEWS.with(|v| {
                        if let Some(r) = v.borrow_mut().get_mut(&self.id) {
                            r.child = h;
                        }
                    });
                    name_window(self.id);
                }
                // Destroyed before it existed (a page popup has no record).
                None if !crate::webpopup::is_popup(self.id) => {
                    if is_windowless(b) {
                        // Not from inside its creation: a windowless browser
                        // is torn down on the spot.
                        let b = b.clone();
                        crate::cef_app::post_fn_delayed_local(
                            Box::new(move || {
                                if let Some(h) = b.host() {
                                    h.close_browser(1);
                                }
                            }),
                            0,
                        );
                    } else if let Some(h) = crate::native::browser_hwnd(b) {
                        crate::native::close(b, h);
                    }
                    return;
                }
                _ => {}
            }
            let queued = VIEWS.with(|v| {
                let mut v = v.borrow_mut();
                let r = v.get_mut(&self.id)?;
                r.browser = Some(b.clone());
                Some(std::mem::take(&mut r.queued))
            });
            place_native(self.id);
            if crate::webpopup::is_popup(self.id) {
                crate::webpopup::browser_created(self.id, b);
                #[cfg(windows)]
                crate::webpopup::native_created(self.id, b);
            }
            // A focus asked for before the browser existed is stale if a menu
            // or prompt has taken the keyboard since: taking it back would
            // close that popup (it closes when it loses focus).
            let busy = window_of(self.id).is_some_and(keyboard_popup_shown);
            for q in queued.unwrap_or_default() {
                if busy && matches!(q, Queued::Focus) {
                    continue;
                }
                run_queued(b, q);
            }
            crate::emit(Event::Created(self.id));
        }

        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut cef::Frame>,
            popup_id: i32,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            _user_gesture: i32,
            popup_features: Option<&PopupFeatures>,
            window_info: Option<&mut WindowInfo>,
            client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut i32>,
        ) -> i32 {
            let url = target_url.map(CefString::to_string).unwrap_or_default();
            if crate::webpopup::refused_scheme(&url) {
                log::warn!("engine: refused a new window for a {} URL", url.split(':').next().unwrap_or(""));
                return 1;
            }
            // A real popup (window.open with a popup's features) opens as one,
            // keeping window.opener: sign-in and payment flows post their
            // result back and close themselves. Never from the app's own pages.
            let from_app = frame.map(|f| crate::is_internal(&CefString::from(&f.url()).to_string())).unwrap_or(true);
            let popup = target_disposition == WindowOpenDisposition::NEW_POPUP || popup_features.is_some_and(|f| f.is_popup != 0);
            if popup && !from_app {
                let (id, win) = crate::webpopup::pending(self.id, popup_id, &url, popup_features);
                if let Some(c) = client {
                    *c = Some(Handlers::new(id, win));
                }
                // A page in a native child window opens a native popup (a
                // Views page's popup gets its Views window in
                // on_popup_browser_view_created).
                #[cfg(windows)]
                if !VIEWS.with(|v| v.borrow().get(&self.id).is_some_and(|r| r.view.is_some())) {
                    if let Some(info) = window_info {
                        crate::webpopup::native_window_info(id, info);
                    }
                }
                #[cfg(not(windows))]
                let _ = window_info;
                if let Some(x) = extra_info {
                    let mut d = dictionary_value_create();
                    if let Some(d) = d.as_mut() {
                        let (script, frame_script) = script_of(self.id).unwrap_or_default();
                        put_scripts(d, &script, &frame_script);
                    }
                    *x = d;
                }
                return 0;
            }
            // Anything else is the shell's: a tab, or a window. A page popup's
            // links open from the tab that opened it.
            crate::emit(Event::NewWindow(crate::webpopup::root_of(self.id), url, open_as(target_disposition)));
            1
        }

        fn on_before_popup_aborted(&self, _browser: Option<&mut Browser>, popup_id: i32) {
            crate::webpopup::aborted(self.id, popup_id);
        }

        /// Never let CEF close a window or layer on a browser's behalf: the
        /// shell tears views down itself (see destroy_view). A page popup's
        /// own window does close with it (window.close()).
        fn do_close(&self, browser: Option<&mut Browser>) -> i32 {
            // A windowless browser closes only when let (it has no window
            // for the shell to take down).
            if browser.as_deref().is_some_and(is_windowless) {
                return 0;
            }
            #[cfg(windows)]
            if browser.as_deref().is_some_and(crate::native::do_close) {
                return 1;
            }
            let _ = browser;
            !crate::webpopup::is_popup(self.id) as i32
        }

        fn on_before_close(&self, browser: Option<&mut Browser>) {
            if let Some(b) = browser {
                crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
            }
            crate::scheme::trust_keys().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
            crate::webpopup::closed(self.id);
            #[cfg(windows)]
            crate::osr::closed(self.id);
            LIVE.with(|l| l.set(l.get().saturating_sub(1)));
            CLOSING_IN.with(|c| c.borrow_mut().remove(&self.id));
            crate::emit(Event::Closed(self.id));
            if QUIT_PENDING.with(|q| q.get()) && LIVE.with(|l| l.get()) == 0 {
                crate::cef_app::post_fn(Box::new(cef::quit_message_loop));
            }
        }
    }
}

/// Whether a browser renders off-screen (see crate::osr).
pub(super) fn is_windowless(b: &Browser) -> bool {
    b.host().is_some_and(|h| h.is_window_rendering_disabled() != 0)
}

/// Where a link the page opens goes, by the disposition Chromium gave it.
pub(crate) fn open_as(d: WindowOpenDisposition) -> OpenAs {
    match d {
        WindowOpenDisposition::NEW_BACKGROUND_TAB => OpenAs::BackgroundTab,
        WindowOpenDisposition::NEW_WINDOW => OpenAs::Window,
        _ => OpenAs::ForegroundTab,
    }
}

/// The native event CEF passes with a key, which differs per OS (unused).
#[cfg(target_os = "windows")]
type OsEvent<'a> = Option<&'a mut sys::MSG>;
#[cfg(target_os = "linux")]
type OsEvent<'a> = Option<&'a mut sys::XEvent>;
#[cfg(target_os = "macos")]
type OsEvent<'a> = *mut u8;

wrap_keyboard_handler! {
    struct Keys {
        id: ViewId,
    }

    impl KeyboardHandler {
        fn on_pre_key_event(&self, _browser: Option<&mut Browser>, event: Option<&KeyEvent>, _os_event: OsEvent<'_>, _is_keyboard_shortcut: Option<&mut i32>) -> i32 {
            let Some(e) = event else { return 0 };
            const VK_MENU: i32 = 0x12;
            if e.type_ == KeyEventType::KEYUP && e.windows_key_code == VK_MENU {
                crate::emit(Event::AltReleased(self.id));
                return 0;
            }
            if e.type_ != KeyEventType::RAWKEYDOWN {
                return 0;
            }
            let m = e.modifiers;
            let key = Key { ctrl: crate::shortcut_ctrl(m, e.windows_key_code as u32, cfg!(target_os = "macos")), shift: m & 2 != 0, alt: m & 8 != 0, vk: e.windows_key_code as u32 };
            // A page popup is not the shell's: its few browser keys are the engine's.
            if crate::webpopup::is_popup(self.id) {
                return crate::webpopup::key(self.id, &key) as i32;
            }
            let used = crate::deliver_key_now(Event::Key(self.id, key));
            // A key the page gets is input it must answer (the hang watch).
            if !used {
                crate::watchdog::input(self.id);
            }
            used as i32
        }
    }
}

wrap_focus_handler! {
    struct Focus {
        id: ViewId,
    }

    impl FocusHandler {
        fn on_got_focus(&self, _browser: Option<&mut Browser>) {
            let seq = FOCUS_SEQ.with(|s| {
                s.set(s.get() + 1);
                s.get()
            });
            FOCUSED.with(|f| f.borrow_mut().insert(self.id, seq));
        }
    }
}

wrap_drag_handler! {
    struct Drags {
        win: WinId,
    }

    impl DragHandler {
        fn on_draggable_regions_changed(&self, _browser: Option<&mut Browser>, _frame: Option<&mut cef::Frame>, regions: Option<&[DraggableRegion]>) {
            // The chrome's -webkit-app-region areas move the window.
            WINDOWS.with(|w| {
                if let Some(r) = w.borrow().get(&self.win) {
                    r.window.set_draggable_regions(regions);
                }
            });
        }
    }
}

wrap_client! {
    pub(crate) struct Handlers {
        id: ViewId,
        win: WinId,
    }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(Display::new(self.id))
        }

        fn render_handler(&self) -> Option<RenderHandler> {
            #[cfg(windows)]
            return crate::osr::handler(self.id);
            #[cfg(not(windows))]
            None
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(Loads::new(self.id))
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(Life::new(self.id))
        }

        fn keyboard_handler(&self) -> Option<KeyboardHandler> {
            Some(Keys::new(self.id))
        }

        fn focus_handler(&self) -> Option<FocusHandler> {
            Some(Focus::new(self.id))
        }


        fn drag_handler(&self) -> Option<DragHandler> {
            Some(Drags::new(self.win))
        }

        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(crate::page::Downloads::new())
        }

        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(crate::page::Permissions::new())
        }

        fn context_menu_handler(&self) -> Option<ContextMenuHandler> {
            Some(crate::page::Menus::new())
        }

        fn find_handler(&self) -> Option<FindHandler> {
            Some(crate::page::Finds::new())
        }

        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            Some(crate::page::Dialogs::new())
        }

        /// A page's IPC call from its renderer (crate::scheme::from_renderer).
        fn on_process_message_received(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _source: ProcessId, message: Option<&mut ProcessMessage>) -> i32 {
            crate::scheme::from_renderer(browser, frame, message) as i32
        }

        fn request_handler(&self) -> Option<RequestHandler> {
            Some(crate::page::Browsing::new(self.id))
        }
    }
}
