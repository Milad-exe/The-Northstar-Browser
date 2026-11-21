//! Every web request a tab makes passes through ns-shield here
//! (features/ad-blocker.js + features/privacy.js over session.webRequest).
//!
//! WebView2 raises `WebResourceRequested` on the UI thread for each request
//! matching the filter; the shield decides and we either let it through,
//! answer it ourselves (block / redirect), or edit its request headers.

use std::{
    cell::RefCell,
    rc::Rc,
    sync::Arc,
};

use ns_shield::{Decision, RequestInfo, ResourceType, Shield};
use webview2_com::{
    take_pwstr, Microsoft::Web::WebView2::Win32::*, NavigationStartingEventHandler,
    WebResourceRequestedEventHandler,
};
use windows::core::{HSTRING, PWSTR};
use wry::{WebView, WebViewExtWindows};

/// App-served origins are answered by wry's own protocol handlers.
fn is_app_url(url: &str) -> bool {
    url.starts_with("http://northstar.localhost/")
        || url.starts_with("http://nsipc.localhost/")
        || url.starts_with("https://northstar.localhost/")
        || url.starts_with("https://nsipc.localhost/")
}

fn is_web(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://") || url.starts_with("ws://") || url.starts_with("wss://")
}

/// Request headers the shield reads.
const READ_HEADERS: &[&str] = &["Referer", "Cookie", "Accept-Language", "Sec-CH-UA", "Sec-CH-UA-Full-Version-List", "Sec-CH-UA-Platform"];

fn header(headers: &ICoreWebView2HttpRequestHeaders, name: &str) -> Option<String> {
    unsafe {
        let mut v = PWSTR::null();
        headers.GetHeader(&HSTRING::from(name), &mut v).ok()?;
        let s = take_pwstr(v);
        (!s.is_empty()).then_some(s)
    }
}

fn respond(env: &ICoreWebView2Environment, args: &ICoreWebView2WebResourceRequestedEventArgs, status: i32, reason: &str, headers: &str) {
    unsafe {
        match env.CreateWebResourceResponse(None, status, &HSTRING::from(reason), &HSTRING::from(headers)) {
            Ok(r) => {
                if let Err(e) = args.SetResponse(&r) {
                    log::warn!("netfilter: set response: {e}");
                }
            }
            Err(e) => log::warn!("netfilter: create response: {e}"),
        }
    }
}

/// Attach the shield to a tab view.
pub fn attach(view: &WebView, shield: Arc<Shield>) -> windows::core::Result<()> {
    let wv = view.webview();
    let ua = shield.user_agent();
    if !ua.is_empty() {
        unsafe {
            if let Ok(s2) = wv.Settings().and_then(|s| windows::core::Interface::cast::<ICoreWebView2Settings2>(&s)) {
                let _ = s2.SetUserAgent(&HSTRING::from(ua.as_str()));
            }
        }
    }
    let env = view.environment();
    let mut token = 0i64;
    // The document a top-level navigation is fetching, so a Document request
    // can be told apart from an iframe's (WebView2 reports both as DOCUMENT).
    let navigating: Rc<RefCell<String>> = Rc::new(RefCell::new(String::new()));
    unsafe {
        wv.AddWebResourceRequestedFilter(&HSTRING::from("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
        {
            let nav = navigating.clone();
            wv.add_NavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut uri = PWSTR::null();
                        if args.Uri(&mut uri).is_ok() {
                            *nav.borrow_mut() = take_pwstr(uri);
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        let nav = navigating.clone();
        wv.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let request = args.Request()?;
                let mut uri = PWSTR::null();
                request.Uri(&mut uri)?;
                let url = take_pwstr(uri);
                if is_app_url(&url) || !is_web(&url) {
                    return Ok(());
                }
                let mut method = PWSTR::null();
                request.Method(&mut method)?;
                let method = take_pwstr(method);
                let mut ctx = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
                args.ResourceContext(&mut ctx)?;
                let main = ctx == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT && *nav.borrow() == url;
                let top = sender
                    .and_then(|s| {
                        let mut src = PWSTR::null();
                        s.Source(&mut src).ok().map(|_| take_pwstr(src))
                    })
                    .filter(|s| is_web(s));
                let headers = request.Headers()?;
                let mut info = RequestInfo::new(url.clone(), ResourceType::from_webview2(ctx.0, main)).with_method(method);
                if let Some(t) = top {
                    info = info.with_top_level(t);
                }
                for h in READ_HEADERS {
                    if let Some(v) = header(&headers, h) {
                        info = info.with_header(*h, v);
                    }
                }
                match shield.on_request(&info) {
                    Decision::Allow => {}
                    Decision::Block => {
                        log::debug!("netfilter: blocked {url}");
                        respond(&env, &args, 403, "Blocked", "");
                    }
                    Decision::Redirect(to) => {
                        let hdrs = format!("Location: {to}\r\nCache-Control: no-store");
                        respond(&env, &args, 307, "Temporary Redirect", &hdrs);
                    }
                    Decision::ModifyHeaders(edits) => {
                        for (name, value) in edits {
                            let n = HSTRING::from(name.as_str());
                            let r = match value {
                                Some(v) => headers.SetHeader(&n, &HSTRING::from(v.as_str())),
                                None => headers.RemoveHeader(&n),
                            };
                            if let Err(e) = r {
                                log::debug!("netfilter: header {name}: {e}");
                            }
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn app_origins_are_left_to_the_protocol_handlers() {
        assert!(is_app_url("http://northstar.localhost/renderer/NewTab/index.html"));
        assert!(is_app_url("http://nsipc.localhost/invoke"));
        assert!(!is_app_url("http://northstar.localhost.example.com/"));
        assert!(is_web("https://example.com/"));
        assert!(!is_web("data:text/html,x"));
    }
}
