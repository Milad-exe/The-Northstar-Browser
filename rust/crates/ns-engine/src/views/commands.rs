//! Commands the shell gives a view (most queued until its browser exists),
//! and what page it shows.

use super::*;

/// Run `q` now, or once the view's browser exists. False when the view is gone.
pub(super) fn run_or_queue(id: ViewId, q: Queued) -> bool {
    let b = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        match &r.browser {
            Some(b) => Some(Some(b.clone())),
            None => {
                r.queued.push(q.clone());
                Some(None)
            }
        }
    });
    match b {
        None => false,
        Some(None) => true,
        Some(Some(b)) => {
            run_queued(&b, q);
            true
        }
    }
}

pub(super) fn run_queued(b: &Browser, q: Queued) {
    match q {
        Queued::Load(url) => {
            if let Some(f) = b.main_frame() {
                f.load_url(Some(&s(&url)));
            }
        }
        Queued::Eval(js) => {
            if let Some(f) = b.main_frame() {
                f.execute_java_script(Some(&s(&js)), None, 0);
            }
        }
        Queued::Focus => {
            // An off-screen page takes the keyboard through its window.
            #[cfg(windows)]
            if is_windowless(b) {
                let id = crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).copied();
                if id.is_some_and(crate::osr::focus) {
                    return;
                }
            }
            if let Some(h) = b.host() {
                h.set_focus(1);
            }
        }
        Queued::Zoom(factor) => {
            if let Some(h) = b.host() {
                // Chromium's zoom level: 1.2^level = factor.
                h.set_zoom_level(factor.max(0.01).ln() / 1.2f64.ln());
            }
        }
        Queued::Muted(on) => {
            if let Some(h) = b.host() {
                h.set_audio_muted(on as i32);
            }
        }
        Queued::Devtools(method, params, request, is_eval) => {
            let id = crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).copied();
            if let (Some(id), Some(h)) = (id, b.host()) {
                send_now(&h, id, None, &method, params, request, is_eval);
            }
        }
    }
}

pub fn load_url(id: ViewId, url: &str) -> bool {
    run_or_queue(id, Queued::Load(url.to_string()))
}

/// The page a popup window shows, by its native handle (diagnostics).
pub fn popup_page(handle: usize) -> Option<String> {
    let id = VIEWS.with(|v| v.borrow().iter().find(|(_, r)| r.popup.as_ref().is_some_and(|p| handle_bits(p.window_handle()) == handle)).map(|(k, _)| *k))?;
    Some(view_url(id).unwrap_or_else(|| format!("view {} (no page)", id.0)))
}

pub fn view_url(id: ViewId) -> Option<String> {
    browser_of(id).and_then(|b| b.main_frame()).map(|f| CefString::from(&f.url()).to_string())
}

/// Run `js` in the view's page (queued until the page exists). False when
/// the view is gone.
pub fn eval(id: ViewId, js: &str) -> bool {
    run_or_queue(id, Queued::Eval(js.to_string()))
}

/// Run `js` as though the user had just acted on the page (DevTools
/// `Runtime.evaluate` with `userGesture`): what picture-in-picture, audio
/// and fullscreen require.
pub fn eval_with_gesture(id: ViewId, js: &str) -> bool {
    send_devtools(id, "Runtime.evaluate", json!({"expression": js, "userGesture": true, "awaitPromise": false}), 0, false)
}

/// Take the page out of its own full screen (a video's), as Escape does in
/// other browsers whatever the page does with the key.
pub fn exit_page_fullscreen(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.exit_fullscreen(1);
    }
}

/// Find `text` in the page; results arrive as [`Event::FindResult`].
pub fn find(id: ViewId, text: &str, forward: bool, find_next: bool) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.find(Some(&s(text)), forward as i32, 0, find_next as i32);
    }
}

pub fn stop_finding(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.stop_finding(1);
    }
}

/// Download `url` as though the page had (it comes back as Event::DownloadStart).
pub fn start_download(id: ViewId, url: &str) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.start_download(Some(&s(url)));
    }
}

pub fn reload(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.reload();
    }
}

pub fn go_back(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.go_back();
    }
}

pub fn go_forward(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.go_forward();
    }
}

pub fn stop(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.stop_load();
    }
}

/// Zoom as a factor (1.0 = 100%).
pub fn set_zoom(id: ViewId, factor: f64) {
    run_or_queue(id, Queued::Zoom(factor));
}

pub fn set_muted(id: ViewId, on: bool) {
    run_or_queue(id, Queued::Muted(on));
}

/// Tell the view the pointer has left it. The chrome never hears it go when
/// it moves onto a page (a child window over it: Chromium reads that leave as
/// still inside), so a toolbar button it crossed kept its hover look.
pub fn pointer_left(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        let e = cef::MouseEvent { x: -1, y: -1, modifiers: 0 };
        h.send_mouse_move_event(Some(&e), 1);
    }
}

pub fn print(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        crate::watchdog::printing(id);
        h.print();
    }
}
