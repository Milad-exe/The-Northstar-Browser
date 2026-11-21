//! The WebView2 side of extensions: make one profile's installed set match
//! the registry (`ICoreWebView2Profile7`).

use serde_json::json;
use webview2_com::{
    take_pwstr, BrowserExtensionEnableCompletedHandler, BrowserExtensionRemoveCompletedHandler, Microsoft::Web::WebView2::Win32::*,
    ProfileAddBrowserExtensionCompletedHandler, ProfileGetBrowserExtensionsCompletedHandler,
};
use windows::core::{Interface, BOOL, HSTRING, PWSTR};
use wry::{WebView, WebViewExtWindows};

use crate::{
    app::{post, Proxy},
    event::UserEvent,
};

/// One registry entry as the profile should have it.
#[derive(Clone, Debug)]
pub struct Wanted {
    pub id: Option<String>,
    pub path: String,
    pub enabled: bool,
}

fn profile_of(view: &WebView) -> windows::core::Result<ICoreWebView2Profile7> {
    unsafe { view.webview().cast::<ICoreWebView2_13>()?.Profile()?.cast::<ICoreWebView2Profile7>() }
}

unsafe fn ext_id(e: &ICoreWebView2BrowserExtension) -> String {
    let mut p = PWSTR::null();
    let _ = e.Id(&mut p);
    take_pwstr(p)
}

unsafe fn set_enabled(e: &ICoreWebView2BrowserExtension, on: bool) {
    let r = e.Enable(
        on,
        &BrowserExtensionEnableCompletedHandler::create(Box::new(|hr| {
            if let Err(err) = hr {
                log::warn!("extensions: enable: {err}");
            }
            Ok(())
        })),
    );
    if let Err(err) = r {
        log::warn!("extensions: enable: {err}");
    }
}

/// Bring the profile of `view` in line with `wanted`: add what is missing,
/// match each one's enabled state, and remove the ids in `removed` (only
/// those: the runtime ships extensions of its own, such as its PDF viewer,
/// which are never ours to touch). Added extensions report their engine id
/// back as `Feature("extensions", "added")`.
pub fn apply(view: &WebView, wanted: Vec<Wanted>, removed: Vec<String>, proxy: Proxy) {
    let profile = match profile_of(view) {
        Ok(p) => p,
        Err(e) => {
            log::warn!("extensions: this runtime cannot host extensions: {e}");
            return;
        }
    };
    let p2 = profile.clone();
    let r = unsafe {
        profile.GetBrowserExtensions(&ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(move |hr, list| {
            hr?;
            let Some(list) = list else { return Ok(()) };
            let mut count = 0u32;
            list.Count(&mut count)?;
            let mut present: Vec<String> = Vec::new();
            for n in 0..count {
                let e = list.GetValueAtIndex(n)?;
                let id = ext_id(&e);
                match wanted.iter().find(|w| w.id.as_deref() == Some(id.as_str())) {
                    Some(want) => {
                        let mut on = BOOL::default();
                        let _ = e.IsEnabled(&mut on);
                        if on.as_bool() != want.enabled {
                            set_enabled(&e, want.enabled);
                        }
                        present.push(id);
                    }
                    None if removed.contains(&id) => {
                        let r = e.Remove(&BrowserExtensionRemoveCompletedHandler::create(Box::new(|hr| {
                            if let Err(err) = hr {
                                log::warn!("extensions: remove: {err}");
                            }
                            Ok(())
                        })));
                        if let Err(err) = r {
                            log::warn!("extensions: remove: {err}");
                        }
                    }
                    None => {}
                }
            }
            for want in wanted.iter().filter(|w| w.id.as_ref().map(|i| !present.contains(i)).unwrap_or(true)) {
                let (path, enabled, proxy) = (want.path.clone(), want.enabled, proxy.clone());
                let r = p2.AddBrowserExtension(
                    &HSTRING::from(want.path.as_str()),
                    &ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |hr, ext| {
                        match (hr, ext) {
                            (Ok(()), Some(e)) => {
                                let id = ext_id(&e);
                                let mut name = PWSTR::null();
                                let _ = e.Name(&mut name);
                                let name = take_pwstr(name);
                                if !enabled {
                                    set_enabled(&e, false);
                                }
                                post(&proxy, UserEvent::Feature("extensions", "added".into(), json!({"path": path, "id": id, "name": name})));
                            }
                            (Err(err), _) => {
                                log::warn!("extensions: add {path}: {err}");
                                post(&proxy, UserEvent::Feature("extensions", "add-failed".into(), json!({"path": path, "error": err.message()})));
                            }
                            _ => {}
                        }
                        Ok(())
                    })),
                );
                if let Err(err) = r {
                    log::warn!("extensions: add: {err}");
                }
            }
            Ok(())
        })))
    };
    if let Err(e) = r {
        log::warn!("extensions: list: {e}");
    }
}
