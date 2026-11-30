//! Navigations and network requests: the shell's filters, and the request
//! handler every view's browser gets.

use super::*;

thread_local! {
    /// Per view: navigation filters (true = cancel).
    static NAV: RefCell<HashMap<ViewId, Vec<NavFilter>>> = RefCell::new(HashMap::new());
}

pub(crate) fn forget_view(view: ViewId) {
    NAV.with(|n| n.borrow_mut().remove(&view));
}

/// A main-frame navigation about to start.
#[derive(Clone, Debug)]
pub struct Navigation {
    pub url: String,
    /// Where the view is now.
    pub current: String,
    pub user_gesture: bool,
    pub redirect: bool,
}

/// Decides a navigation; `true` cancels it. Runs on the UI thread while CEF
/// waits, so it must not call back into the shell's state (post instead).
pub type NavFilter = Box<dyn Fn(&Navigation) -> bool>;

/// Add a filter to `view`'s main-frame navigations.
pub fn add_navigation_filter(view: ViewId, f: NavFilter) {
    NAV.with(|n| n.borrow_mut().entry(view).or_default().push(f));
}

fn navigation_cancelled(view: ViewId, nav: &Navigation) -> bool {
    NAV.with(|n| n.borrow().get(&view).map(|fs| fs.iter().any(|f| f(nav))).unwrap_or(false))
}

/// What a request is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resource {
    MainFrame,
    SubFrame,
    Stylesheet,
    Script,
    Image,
    Font,
    Media,
    Xhr,
    Ping,
    CspReport,
    Other,
}

fn resource_of(r: &Request) -> Resource {
    use sys::cef_resource_type_t as T;
    match *r.resource_type().as_ref() {
        T::RT_MAIN_FRAME | T::RT_NAVIGATION_PRELOAD_MAIN_FRAME => Resource::MainFrame,
        T::RT_SUB_FRAME | T::RT_NAVIGATION_PRELOAD_SUB_FRAME => Resource::SubFrame,
        T::RT_STYLESHEET => Resource::Stylesheet,
        T::RT_SCRIPT | T::RT_WORKER | T::RT_SHARED_WORKER | T::RT_SERVICE_WORKER => Resource::Script,
        T::RT_IMAGE | T::RT_FAVICON => Resource::Image,
        T::RT_FONT_RESOURCE => Resource::Font,
        T::RT_MEDIA => Resource::Media,
        T::RT_XHR => Resource::Xhr,
        T::RT_PING => Resource::Ping,
        T::RT_CSP_REPORT => Resource::CspReport,
        _ => Resource::Other,
    }
}

/// One web request, as the shell's filter sees it (on CEF's IO thread).
#[derive(Clone, Debug)]
pub struct NetRequest {
    pub view: Option<ViewId>,
    pub url: String,
    pub method: String,
    pub resource: Resource,
    /// The view's top-level document.
    pub top: Option<String>,
    /// The request headers the filter asked for (see [`crate::Config::request_headers`]).
    pub headers: Vec<(String, String)>,
}

/// The filter's answer.
#[derive(Clone, Debug, PartialEq)]
pub enum NetDecision {
    Allow,
    Block,
    Redirect(String),
    /// Set (`Some`) or remove (`None`) request headers.
    Headers(Vec<(String, Option<String>)>),
}

pub type RequestFilter = std::sync::Arc<dyn Fn(&NetRequest) -> NetDecision + Send + Sync>;

/// Apply the filter's header edits. CEF has no per-header remove, but the
/// whole map can be replaced, so it is rebuilt without the removed (and
/// with the set) headers; the referrer lives outside that map and is
/// replaced with its own call, keeping the request's policy.
fn edit_headers(req: &mut Request, edits: Vec<(String, Option<String>)>) {
    let (referrer, edits): (Vec<_>, Vec<_>) = edits.into_iter().partition(|(n, _)| n.eq_ignore_ascii_case("referer"));
    if let Some((_, v)) = referrer.into_iter().last() {
        let policy = req.referrer_policy();
        req.set_referrer(Some(&s(v.as_deref().unwrap_or(""))), policy);
    }
    if edits.is_empty() {
        return;
    }
    let mut old = CefStringMultimap::new();
    req.header_map(Some(&mut old));
    let mut map = CefStringMultimap::new();
    for (k, values) in old {
        if edits.iter().any(|(n, _)| n.eq_ignore_ascii_case(&k)) {
            continue;
        }
        for v in values {
            map.append(&k, &v);
        }
    }
    for (name, value) in &edits {
        if let Some(v) = value {
            map.append(name, v);
        }
    }
    req.set_header_map(Some(&mut map));
}

fn is_web(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://") || url.starts_with("ws://") || url.starts_with("wss://")
}

wrap_resource_request_handler! {
    pub(crate) struct Requests {}

    impl ResourceRequestHandler {
        fn on_before_resource_load(&self, browser: Option<&mut Browser>, _frame: Option<&mut cef::Frame>, request: Option<&mut Request>, _callback: Option<&mut Callback>) -> ReturnValue {
            let cont = ReturnValue::from(sys::cef_return_value_t::RV_CONTINUE);
            let Some(req) = request else { return cont };
            let Some(filter) = crate::cef_app::shared().request_filter.clone() else { return cont };
            let url = us(&req.url());
            if !is_web(&url) {
                return cont;
            }
            let top = browser.as_ref().and_then(|b| b.main_frame()).map(|f| us(&f.url())).filter(|u| is_web(u));
            let view = view_of(browser);
            let headers = crate::cef_app::shared()
                .request_headers
                .iter()
                .filter_map(|h| {
                    // CEF keeps the referrer out of the header map.
                    let v = if h.eq_ignore_ascii_case("referer") { us(&req.referrer_url()) } else { us(&req.header_by_name(Some(&s(h)))) };
                    (!v.is_empty()).then(|| (h.clone(), v))
                })
                .collect();
            let info = NetRequest { view, url, method: us(&req.method()), resource: resource_of(req), top, headers };
            match filter(&info) {
                NetDecision::Allow => cont,
                NetDecision::Block => ReturnValue::from(sys::cef_return_value_t::RV_CANCEL),
                NetDecision::Redirect(to) => {
                    req.set_url(Some(&s(&to)));
                    cont
                }
                NetDecision::Headers(edits) => {
                    edit_headers(req, edits);
                    cont
                }
            }
        }
    }
}

wrap_request_handler! {
    pub(crate) struct Browsing {
        id: ViewId,
    }

    impl RequestHandler {
        fn on_before_browse(&self, browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, request: Option<&mut Request>, user_gesture: i32, is_redirect: i32) -> i32 {
            let (Some(f), Some(r)) = (frame, request) else { return 0 };
            if f.is_main() == 0 {
                return 0;
            }
            if is_redirect == 0 {
                drop_auths(self.id);
            }
            let current = browser.and_then(|b| b.main_frame()).map(|m| us(&m.url())).unwrap_or_default();
            let nav = Navigation { url: us(&r.url()), current, user_gesture: user_gesture != 0, redirect: is_redirect != 0 };
            navigation_cancelled(self.id, &nav) as i32
        }

        /// Ctrl+click, middle-click and Shift+click on a plain link come here
        /// (target=_blank links go through on_before_popup): left alone, the
        /// engine would load them in this page. They are the shell's to open.
        fn on_open_urlfrom_tab(&self, _browser: Option<&mut Browser>, _frame: Option<&mut cef::Frame>, target_url: Option<&CefString>, target_disposition: WindowOpenDisposition, _user_gesture: i32) -> i32 {
            let new = [WindowOpenDisposition::NEW_FOREGROUND_TAB, WindowOpenDisposition::NEW_BACKGROUND_TAB, WindowOpenDisposition::NEW_WINDOW];
            if !new.contains(&target_disposition) {
                return 0;
            }
            let url = target_url.map(CefString::to_string).unwrap_or_default();
            if !crate::webpopup::refused_scheme(&url) {
                crate::emit(Event::NewWindow(crate::webpopup::root_of(self.id), url, crate::views::open_as(target_disposition)));
            }
            1
        }


        fn resource_request_handler(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut cef::Frame>,
            _request: Option<&mut Request>,
            _is_navigation: i32,
            _is_download: i32,
            _request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut i32>,
        ) -> Option<ResourceRequestHandler> {
            crate::cef_app::shared().request_filter.as_ref().map(|_| Requests::new())
        }

        fn on_render_process_terminated(&self, _browser: Option<&mut Browser>, _status: TerminationStatus, _error_code: i32, _error_string: Option<&CefString>) {
            crate::watchdog::reset(self.id);
            crate::emit(Event::Crashed(self.id));
        }

        /// A site or proxy asks for a username and password (Basic, Digest,
        /// NTLM…): the shell's sign-in card answers. Asked on the IO thread;
        /// the request waits on the callback. CEF only asks here because of
        /// `--disable-chrome-login-prompt` (cef_app.rs).
        fn auth_credentials(&self, _browser: Option<&mut Browser>, origin_url: Option<&CefString>, is_proxy: i32, host: Option<&CefString>, port: i32, realm: Option<&CefString>, scheme: Option<&CefString>, callback: Option<&mut AuthCallback>) -> i32 {
            let Some(cb) = callback else { return 0 };
            let str_of = |v: Option<&CefString>| v.map(CefString::to_string).unwrap_or_default();
            let ask = Auth { view: self.id, url: str_of(origin_url), proxy: is_proxy != 0, host: str_of(host), port, realm: str_of(realm), scheme: str_of(scheme) };
            let cb = SendAuth(cb.clone());
            crate::cef_app::post_fn(Box::new(move || open_auth(ask, cb)));
            1
        }

        fn on_certificate_error(&self, _browser: Option<&mut Browser>, cert_error: Errorcode, request_url: Option<&CefString>, ssl_info: Option<&mut Sslinfo>, callback: Option<&mut Callback>) -> i32 {
            // CEF asks only for main-frame loads; a subresource with a bad
            // certificate is cancelled without asking.
            let Some(cb) = callback else { return 0 };
            let id = next_id();
            CERTS.with(|m| m.borrow_mut().insert(id, cb.clone()));
            let cert = ssl_info.and_then(|i| i.x509_certificate()).map(|c| certificate_of(&c));
            let url = request_url.map(CefString::to_string).unwrap_or_default();
            crate::emit(Event::CertificateError { view: self.id, id, url, error: cert_error_name(*cert_error.as_ref() as i32).into(), cert });
            1
        }
    }
}
