//! Small view operations the shell uses across feature areas.

use crate::view::WebView;

/// Round a view's corners (layout pixels). A page view's own window is
/// clipped to the shape (ns-engine native.rs); overlays are popup windows
/// the OS rounds already (ns-engine popup.rs), so for them this is a no-op.
pub fn round(view: &WebView, _width: i32, _height: i32, radius: i32, _scale: f64) {
    ns_engine::set_corner_radius(view.id(), radius as f64);
}

/// Lift a view above its siblings (a page-layer view over the tabs).
pub fn raise(view: &WebView) {
    view.raise();
}

pub fn set_muted(view: &WebView, muted: bool) {
    view.set_muted(muted);
}

/// Run `js` in the page as though the user had just acted on it.
/// Picture-in-picture refuses a script without activation.
pub fn eval_with_gesture(view: &WebView, js: &str) -> bool {
    view.eval_with_gesture(js)
}

pub fn stop(view: &WebView) {
    view.stop();
}

pub fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

/// Guard a page view built on the browser's own profile: a navigation from
/// an internal page to the web is cancelled and loads in a view on the tab's
/// own profile instead (features/nav "leave-ui"). Web pages cannot navigate
/// onto internal pages at all — the scheme is display-isolated.
pub fn guard_ui_view(view: &WebView, key: crate::ipc::ViewKey, proxy: crate::app::Proxy) {
    view.on_navigate(move |nav| {
        let web = nav.url.starts_with("http://") || nav.url.starts_with("https://");
        if web && crate::assets::is_internal(&nav.current) && !nav.redirect {
            crate::app::post(&proxy, crate::event::UserEvent::Feature("nav", "leave-ui".into(), serde_json::json!({"key": key.encode(), "url": nav.url})));
            return true;
        }
        false
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn base64() {
        assert_eq!(super::b64(b"Man"), "TWFu");
        assert_eq!(super::b64(b"Ma"), "TWE=");
        assert_eq!(super::b64(b"M"), "TQ==");
    }
}
