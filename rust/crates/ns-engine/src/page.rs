//! What a page asks of the browser: downloads, permissions, the context
//! menu, find in page, navigations and every network request.
//!
//! Each request that waits on the shell keeps its CEF callback here, keyed
//! by the id the matching [`Event`] carried, until the shell answers.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::Path,
};

use cef::*;
use serde_json::{json, Value};

use crate::{Event, ViewId};

thread_local! {
    static NEXT: Cell<u64> = const { Cell::new(1) };
    static BEFORE_DL: RefCell<HashMap<u32, BeforeDownloadCallback>> = RefCell::new(HashMap::new());
    static DL: RefCell<HashMap<u32, DownloadItemCallback>> = RefCell::new(HashMap::new());
    static PERMS: RefCell<HashMap<u64, Perm>> = RefCell::new(HashMap::new());
    static MENUS: RefCell<HashMap<u64, Menu>> = RefCell::new(HashMap::new());
    /// Per view: navigation filters (true = cancel).
    static NAV: RefCell<HashMap<ViewId, Vec<NavFilter>>> = RefCell::new(HashMap::new());
}

fn next_id() -> u64 {
    NEXT.with(|n| n.replace(n.get() + 1))
}

fn s(v: &str) -> CefString {
    CefString::from(v)
}

fn us(v: &CefStringUserfree) -> String {
    CefString::from(v).to_string()
}

fn view_of(browser: Option<&mut Browser>) -> Option<ViewId> {
    let id = browser?.identifier();
    crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).get(&id).copied()
}

pub(crate) fn forget_view(view: ViewId) {
    NAV.with(|n| n.borrow_mut().remove(&view));
}

// ── Downloads ────────────────────────────────────────────────────────────────

/// Where a download is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadState {
    Progressing,
    Paused,
    Completed,
    Cancelled,
    Interrupted,
}

/// Start the held download `id` at `path`, or cancel it (`None`).
pub fn download_continue(id: u32, path: Option<&Path>) {
    let Some(cb) = BEFORE_DL.with(|m| m.borrow_mut().remove(&id)) else { return };
    match path {
        Some(p) => cb.cont(Some(&s(&p.to_string_lossy())), 0),
        // A held download that is never continued is dropped by the engine;
        // continuing to nowhere is not possible, so cancel on the first update.
        None => {
            DL_CANCEL.with(|c| c.borrow_mut().push(id));
        }
    }
}

thread_local! {
    static DL_CANCEL: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// cancel | pause | resume a live download. False when it is gone.
pub fn download_op(id: u32, action: &str) -> bool {
    DL.with(|m| {
        let m = m.borrow();
        let Some(cb) = m.get(&id) else { return false };
        match action {
            "cancel" => cb.cancel(),
            "pause" => cb.pause(),
            _ => cb.resume(),
        }
        true
    })
}

wrap_download_handler! {
    pub(crate) struct Downloads {}

    impl DownloadHandler {
        fn can_download(&self, _browser: Option<&mut Browser>, _url: Option<&CefString>, _request_method: Option<&CefString>) -> i32 {
            1
        }

        fn on_before_download(&self, browser: Option<&mut Browser>, item: Option<&mut DownloadItem>, suggested_name: Option<&CefString>, callback: Option<&mut BeforeDownloadCallback>) -> i32 {
            let (Some(item), Some(cb)) = (item, callback) else { return 0 };
            let id = item.id();
            BEFORE_DL.with(|m| m.borrow_mut().insert(id, cb.clone()));
            let view = view_of(browser);
            crate::emit(Event::DownloadStart {
                view,
                id,
                url: us(&item.url()),
                suggested: suggested_name.map(CefString::to_string).unwrap_or_default(),
                mime: us(&item.mime_type()),
                total: item.total_bytes(),
            });
            1
        }

        fn on_download_updated(&self, _browser: Option<&mut Browser>, item: Option<&mut DownloadItem>, callback: Option<&mut DownloadItemCallback>) {
            let Some(item) = item else { return };
            let id = item.id();
            if let Some(cb) = callback {
                if DL_CANCEL.with(|c| {
                    let mut c = c.borrow_mut();
                    let hit = c.contains(&id);
                    c.retain(|x| *x != id);
                    hit
                }) {
                    cb.cancel();
                    return;
                }
                DL.with(|m| m.borrow_mut().insert(id, cb.clone()));
            }
            let state = if item.is_complete() != 0 {
                DownloadState::Completed
            } else if item.is_canceled() != 0 {
                DownloadState::Cancelled
            } else if item.is_interrupted() != 0 {
                DownloadState::Interrupted
            } else if item.is_paused() != 0 {
                DownloadState::Paused
            } else {
                DownloadState::Progressing
            };
            if !matches!(state, DownloadState::Progressing | DownloadState::Paused) {
                DL.with(|m| m.borrow_mut().remove(&id));
            }
            crate::emit(Event::DownloadUpdate {
                id,
                state,
                received: item.received_bytes(),
                total: item.total_bytes(),
                path: us(&item.full_path()),
            });
        }
    }
}

// ── Permissions ──────────────────────────────────────────────────────────────

enum Perm {
    Media(MediaAccessCallback, u32),
    Prompt(PermissionPromptCallback),
}

fn media_kinds(bits: u32) -> Vec<&'static str> {
    let mut v = Vec::new();
    if bits & 1 != 0 {
        v.push("microphone");
    }
    if bits & 2 != 0 {
        v.push("camera");
    }
    if bits & 12 != 0 {
        v.push("screen");
    }
    v
}

fn prompt_kinds(bits: u32) -> Vec<&'static str> {
    const NAMES: &[(u32, &str)] = &[
        (4, "camera"),
        (2, "camera"),
        (4096, "microphone"),
        (256, "location"),
        (32768, "notifications"),
        (16, "clipboard-read"),
        (16384, "automatic-downloads"),
        (128, "local-fonts"),
        (8192, "midi"),
        (8388608, "window-management"),
        (16777216, "file-system"),
        (268435456, "sensors"),
        (131072, "pointer-lock"),
        (65536, "keyboard-lock"),
        (1048576, "storage-access"),
        (32, "storage-access"),
        (262144, "protected-media"),
        (2048, "idle-detection"),
    ];
    let mut v: Vec<&'static str> = Vec::new();
    for (bit, name) in NAMES {
        if bits & bit != 0 && !v.contains(name) {
            v.push(name);
        }
    }
    if v.is_empty() && bits != 0 {
        v.push("other");
    }
    v
}

thread_local! {
    /// Site decisions the shell has made: (origin, kind) → allowed. Each
    /// profile's context gets them as it initializes.
    static DECIDED: RefCell<HashMap<(String, &'static str), bool>> = RefCell::new(HashMap::new());
}

/// The engine's own setting for a managed permission kind.
fn setting_type(kind: &str) -> Option<(&'static str, ContentSettingTypes)> {
    Some(match kind {
        "notifications" => ("notifications", ContentSettingTypes::NOTIFICATIONS),
        "location" => ("location", ContentSettingTypes::GEOLOCATION),
        "camera" => ("camera", ContentSettingTypes::MEDIASTREAM_CAMERA),
        "microphone" => ("microphone", ContentSettingTypes::MEDIASTREAM_MIC),
        _ => return None,
    })
}

fn put_setting(ctx: &RequestContext, origin: &str, t: ContentSettingTypes, allow: Option<bool>) {
    let url = CefString::from(format!("{}/", origin.trim_end_matches('/')).as_str());
    let value = match allow {
        Some(true) => ContentSettingValues::ALLOW,
        Some(false) => ContentSettingValues::BLOCK,
        None => ContentSettingValues::DEFAULT,
    };
    ctx.set_content_setting(Some(&url), Some(&url), t, value);
}

/// Chromium remembers every permission it was told to grant or deny, so a
/// site it remembers never asks again and the shell's record would stop
/// being the truth. Set `origin`'s `kind` (notifications, location, camera,
/// microphone) to the shell's decision in every profile — or, with `None`,
/// back to asking. `private`: in the private contexts instead (never
/// remembered for contexts made later).
pub fn set_site_permission(origin: &str, kind: &str, allow: Option<bool>, private: bool) {
    let Some((name, t)) = setting_type(kind) else {
        log::warn!("engine: no site setting for permission {kind}");
        return;
    };
    if !private {
        DECIDED.with(|d| match allow {
            Some(a) => d.borrow_mut().insert((origin.to_string(), name), a),
            None => d.borrow_mut().remove(&(origin.to_string(), name)),
        });
        if let Some(g) = request_context_get_global_context() {
            put_setting(&g, origin, t, allow);
        }
    }
    crate::views::each_context_private(|c, p| {
        if p == private {
            put_setting(c, origin, t, allow);
        }
    });
}

/// A profile's context is ready: the decisions made so far apply to it.
pub(crate) fn apply_site_permissions(ctx: &RequestContext) {
    let all: Vec<((String, &'static str), bool)> = DECIDED.with(|d| d.borrow().iter().map(|(k, v)| (k.clone(), *v)).collect());
    for ((origin, kind), allow) in all {
        if let Some((_, t)) = setting_type(kind) {
            put_setting(ctx, &origin, t, Some(allow));
        }
    }
}

/// Answer permission request `id`. False when it was already answered.
pub fn permission_answer(id: u64, allow: bool) -> bool {
    let Some(p) = PERMS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    match p {
        Perm::Media(cb, bits) => {
            if allow {
                cb.cont(bits)
            } else {
                cb.cancel()
            }
        }
        Perm::Prompt(cb) => {
            let r = if allow { sys::cef_permission_request_result_t::CEF_PERMISSION_RESULT_ACCEPT } else { sys::cef_permission_request_result_t::CEF_PERMISSION_RESULT_DENY };
            cb.cont(PermissionRequestResult::from(r));
        }
    }
    true
}

wrap_permission_handler! {
    pub(crate) struct Permissions {}

    impl PermissionHandler {
        fn on_request_media_access_permission(&self, browser: Option<&mut Browser>, _frame: Option<&mut cef::Frame>, origin: Option<&CefString>, requested: u32, callback: Option<&mut MediaAccessCallback>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            let id = next_id();
            PERMS.with(|m| m.borrow_mut().insert(id, Perm::Media(cb.clone(), requested)));
            crate::emit(Event::Permission { view, id, origin: origin.map(CefString::to_string).unwrap_or_default(), kinds: media_kinds(requested) });
            1
        }

        fn on_show_permission_prompt(&self, browser: Option<&mut Browser>, _prompt_id: u64, origin: Option<&CefString>, requested: u32, callback: Option<&mut PermissionPromptCallback>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            let id = next_id();
            PERMS.with(|m| m.borrow_mut().insert(id, Perm::Prompt(cb.clone())));
            crate::emit(Event::Permission { view, id, origin: origin.map(CefString::to_string).unwrap_or_default(), kinds: prompt_kinds(requested) });
            1
        }
    }
}

// ── Page dialogs ─────────────────────────────────────────────────────────────

/// A page's alert / confirm / prompt or leave-page question, waiting on the
/// shell's own dialog (Chromium's would carry its look, and an Alloy view
/// without a handler drops alert/confirm/prompt silently).
struct Dialog {
    view: ViewId,
    cb: JsdialogCallback,
    /// The leave-page question (closing a page answers it "leave").
    unload: bool,
}

thread_local! {
    static DIALOGS: RefCell<HashMap<u64, Dialog>> = RefCell::new(HashMap::new());
}

/// Answer page dialog `id`: OK / Leave (`ok`) or Cancel, with a prompt's
/// text. False when it was already answered or dropped.
pub fn dialog_answer(id: u64, ok: bool, text: Option<&str>) -> bool {
    let Some(d) = DIALOGS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    log::debug!("engine: dialog {id} answered {ok}");
    d.cb.cont(ok as i32, text.map(s).as_ref());
    true
}

/// A page going away: its dialogs are answered as Chromium would — the
/// leave-page question lets it go, the others cancel.
pub(crate) fn drop_dialogs(view: ViewId) {
    let gone: Vec<Dialog> = DIALOGS.with(|m| {
        let mut m = m.borrow_mut();
        let ids: Vec<u64> = m.iter().filter(|(_, d)| d.view == view).map(|(k, _)| *k).collect();
        ids.into_iter().filter_map(|k| m.remove(&k)).collect()
    });
    for d in gone {
        d.cb.cont(d.unload as i32, None);
    }
}

fn open_dialog(view: ViewId, cb: &JsdialogCallback, unload: bool, kind: &'static str, origin: String, message: String, default: String) {
    let id = next_id();
    DIALOGS.with(|m| m.borrow_mut().insert(id, Dialog { view, cb: cb.clone(), unload }));
    crate::emit(Event::Dialog { view, id, kind, origin, message, default });
}

wrap_jsdialog_handler! {
    pub(crate) struct Dialogs {}

    impl JsdialogHandler {
        fn on_jsdialog(&self, browser: Option<&mut Browser>, origin_url: Option<&CefString>, dialog_type: JsdialogType, message_text: Option<&CefString>, default_prompt_text: Option<&CefString>, callback: Option<&mut JsdialogCallback>, _suppress_message: Option<&mut i32>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            let kind = if dialog_type == JsdialogType::CONFIRM {
                "confirm"
            } else if dialog_type == JsdialogType::PROMPT {
                "prompt"
            } else {
                "alert"
            };
            let str_of = |v: Option<&CefString>| v.map(CefString::to_string).unwrap_or_default();
            open_dialog(view, cb, false, kind, str_of(origin_url), str_of(message_text), str_of(default_prompt_text));
            1
        }

        fn on_before_unload_dialog(&self, browser: Option<&mut Browser>, _message_text: Option<&CefString>, is_reload: i32, callback: Option<&mut JsdialogCallback>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            // Pages' own text has not been shown since Chrome 51; neither is it here.
            open_dialog(view, cb, true, if is_reload != 0 { "reload" } else { "leave" }, String::new(), String::new(), String::new());
            1
        }

        fn on_reset_dialog_state(&self, browser: Option<&mut Browser>) {
            // CEF drops the callbacks: the shell's dialog goes too.
            let Some(view) = view_of(browser) else { return };
            let ids: Vec<u64> = DIALOGS.with(|m| {
                let mut m = m.borrow_mut();
                let ids: Vec<u64> = m.iter().filter(|(_, d)| d.view == view).map(|(k, _)| *k).collect();
                for k in &ids {
                    m.remove(k);
                }
                ids
            });
            for id in ids {
                crate::emit(Event::DialogClosed { view, id });
            }
        }
    }
}

// ── Context menu ─────────────────────────────────────────────────────────────

struct Menu {
    browser: Browser,
    frame: Option<cef::Frame>,
    x: i32,
    y: i32,
    link: String,
    src: String,
    page: String,
    misspelled: String,
}

/// The commands a context menu can run, as (name, command id).
const COMMANDS: &[(&str, i32)] = &[
    ("undo", 1),
    ("redo", 2),
    ("cut", 3),
    ("copy", 4),
    ("paste", 5),
    ("pasteAndMatchStyle", 6),
    ("selectAll", 7),
    ("saveLinkAs", 8),
    ("saveImageAs", 9),
    ("saveAs", 10),
    ("inspectElement", 11),
    // A video's or audio's file: the same download as an image's.
    ("saveMediaAs", 9),
];

/// Close context menu `id`, running command `cmd` (from its `native` list).
pub fn context_command(id: u64, cmd: Option<i32>) {
    let Some(m) = MENUS.with(|x| x.borrow_mut().remove(&id)) else { return };
    let Some(cmd) = cmd else { return };
    let frame = m.frame.clone().or_else(|| m.browser.focused_frame()).or_else(|| m.browser.main_frame());
    let host = m.browser.host();
    match cmd {
        1..=7 => {
            if let Some(f) = frame {
                match cmd {
                    1 => f.undo(),
                    2 => f.redo(),
                    3 => f.cut(),
                    4 => f.copy(),
                    5 => f.paste(),
                    6 => f.paste_and_match_style(),
                    _ => f.select_all(),
                }
            }
        }
        8 | 9 | 10 => {
            let url = match cmd {
                8 => &m.link,
                9 => &m.src,
                _ => &m.page,
            };
            if let Some(h) = host {
                h.start_download(Some(&s(url)));
            }
        }
        11 => {
            if let Some(h) = host {
                h.show_dev_tools(Some(&WindowInfo::default()), None, None, Some(&Point { x: m.x, y: m.y }));
            }
        }
        _ => {}
    }
}

// ── Sign-in requests ─────────────────────────────────────────────────────────

/// A site's or proxy's request for a username and password.
#[derive(Clone, Debug)]
pub struct Auth {
    pub view: ViewId,
    /// The origin asking.
    pub url: String,
    pub proxy: bool,
    pub host: String,
    pub port: i32,
    pub realm: String,
    /// `basic`, `digest`, …
    pub scheme: String,
}

/// CEF's auth callback may be used from any thread; it is asked for on the
/// IO thread and answered from the UI thread.
struct SendAuth(AuthCallback);
// SAFETY: CefAuthCallback is reference-counted thread-safely and its methods
// may be called on any thread (cef_auth_callback.h).
unsafe impl Send for SendAuth {}

thread_local! {
    static AUTHS: RefCell<HashMap<u64, (ViewId, AuthCallback)>> = RefCell::new(HashMap::new());
}

fn open_auth(ask: Auth, cb: SendAuth) {
    let id = next_id();
    log::debug!("engine: sign-in {id} asked by {} (proxy {})", ask.url, ask.proxy);
    AUTHS.with(|m| m.borrow_mut().insert(id, (ask.view, cb.0)));
    crate::emit(Event::Auth { id, ask });
}

/// Answer sign-in request `id` with a username and password, or cancel it
/// (`None`: the page then shows the server's own 401 response). False when
/// it was already answered or dropped.
pub fn auth_answer(id: u64, login: Option<(&str, &str)>) -> bool {
    let Some((_, cb)) = AUTHS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    log::debug!("engine: sign-in {id} answered ({})", if login.is_some() { "credentials" } else { "cancel" });
    match login {
        Some((user, pass)) => cb.cont(Some(&s(user)), Some(&s(pass))),
        None => cb.cancel(),
    }
    true
}

/// A page going away or navigating elsewhere: its sign-in requests are
/// cancelled, and their cards go (as Chrome's prompt does).
pub(crate) fn drop_auths(view: ViewId) {
    let gone: Vec<(u64, AuthCallback)> = AUTHS.with(|m| {
        let mut m = m.borrow_mut();
        let ids: Vec<u64> = m.iter().filter(|(_, (v, _))| *v == view).map(|(k, _)| *k).collect();
        ids.into_iter().filter_map(|k| m.remove(&k).map(|(_, cb)| (k, cb))).collect()
    });
    for (id, cb) in gone {
        cb.cancel();
        crate::emit(Event::DialogClosed { view, id });
    }
}

/// Forget HTTP authentication (Basic/Digest) in every profile, as clearing
/// cookies does in Electron (`session.clearAuthCache`).
pub fn clear_auth_credentials() {
    if let Some(g) = request_context_get_global_context() {
        g.clear_http_auth_credentials(None);
    }
    crate::views::each_context(|c| c.clear_http_auth_credentials(None));
}

/// Run an edit command (`undo`, `redo`, `cut`, `copy`, `paste`, `selectAll`)
/// in `view`'s focused frame, as the Edit menu does. False when there is none.
pub fn edit_command(view: ViewId, name: &str) -> bool {
    let Some(b) = crate::views::browser_of(view) else { return false };
    let Some(f) = b.focused_frame().or_else(|| b.main_frame()) else { return false };
    match name {
        "undo" => f.undo(),
        "redo" => f.redo(),
        "cut" => f.cut(),
        "copy" => f.copy(),
        "paste" => f.paste(),
        "selectAll" => f.select_all(),
        _ => return false,
    }
    true
}

/// Close context menu `id` with a spelling fix: replace the misspelled word
/// with `word`, or (`None`) add the misspelled word to the dictionary.
pub fn context_spelling(id: u64, word: Option<&str>) {
    let Some(m) = MENUS.with(|x| x.borrow_mut().remove(&id)) else { return };
    let Some(h) = m.browser.host() else { return };
    match word {
        Some(w) => h.replace_misspelling(Some(&s(w))),
        None if !m.misspelled.is_empty() => h.add_word_to_dictionary(Some(&s(&m.misspelled))),
        None => {}
    }
}

wrap_context_menu_handler! {
    pub(crate) struct Menus {}

    impl ContextMenuHandler {
        fn on_before_context_menu(&self, browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, params: Option<&mut ContextMenuParams>, model: Option<&mut MenuModel>) {
            // The shell draws its own menu; the engine's never shows.
            if let Some(m) = model {
                m.clear();
            }
            let (Some(b), Some(p)) = (browser, params) else { return };
            let Some(view) = view_of(Some(&mut b.clone())) else { return };
            let flags = p.edit_state_flags().as_ref().0 as u32;
            let media = match *p.media_type().as_ref() {
                sys::cef_context_menu_media_type_t::CM_MEDIATYPE_IMAGE => "image",
                sys::cef_context_menu_media_type_t::CM_MEDIATYPE_VIDEO => "video",
                sys::cef_context_menu_media_type_t::CM_MEDIATYPE_AUDIO => "audio",
                _ => "",
            };
            let opt = |v: String| if v.is_empty() { Value::Null } else { Value::String(v) };
            let (link, src, page) = (us(&p.link_url()), us(&p.source_url()), us(&p.page_url()));
            let selection = us(&p.selection_text());
            let editable = p.is_editable() != 0;
            let mut native: Vec<Value> = Vec::new();
            let mut add = |name: &str, on: bool| {
                if let Some((_, c)) = COMMANDS.iter().find(|(n, _)| *n == name) {
                    native.push(json!([name, c, on]));
                }
            };
            if editable {
                add("undo", flags & 1 != 0);
                add("redo", flags & 2 != 0);
                add("cut", flags & 4 != 0);
                add("paste", flags & 16 != 0);
                add("pasteAndMatchStyle", flags & 16 != 0);
            }
            add("copy", flags & 8 != 0);
            add("selectAll", flags & 64 != 0 || !editable);
            if !link.is_empty() {
                add("saveLinkAs", true);
            }
            if media == "image" && !src.is_empty() {
                add("saveImageAs", true);
            }
            let mflags = p.media_state_flags().as_ref().0 as u32;
            if matches!(media, "video" | "audio") && !src.is_empty() && mflags & 16 != 0 {
                add("saveMediaAs", true);
            }
            if link.is_empty() && media.is_empty() && selection.is_empty() && !editable {
                add("saveAs", true);
            }
            add("inspectElement", true);
            let misspelled = us(&p.misspelled_word());
            let mut list = CefStringList::new();
            let suggestions: Vec<String> = if misspelled.is_empty() || p.dictionary_suggestions(Some(&mut list)) == 0 {
                Vec::new()
            } else {
                list.into_iter().map(|x| x.to_string()).collect()
            };
            let (x, y) = (p.xcoord(), p.ycoord());
            let id = next_id();
            let info = json!({
                "x": x, "y": y, "media": media, "link": opt(link.clone()), "linkText": Value::Null,
                "src": opt(src.clone()), "selection": opt(selection), "editable": editable,
                "page": page, "native": native,
                "mediaLoop": mflags & 8 != 0, "mediaControls": mflags & 128 != 0,
                "misspelled": opt(misspelled.clone()), "suggestions": suggestions,
            });
            MENUS.with(|m| m.borrow_mut().insert(id, Menu { browser: b.clone(), frame: frame.map(|f| f.clone()), x, y, link, src, page, misspelled }));
            crate::emit(Event::ContextMenu { view, id, info });
        }
    }
}

// ── Find ─────────────────────────────────────────────────────────────────────

wrap_find_handler! {
    pub(crate) struct Finds {}

    impl FindHandler {
        fn on_find_result(&self, browser: Option<&mut Browser>, _identifier: i32, count: i32, _selection_rect: Option<&cef::Rect>, active: i32, final_update: i32) {
            if let Some(view) = view_of(browser) {
                crate::emit(Event::FindResult { view, active, count, done: final_update != 0 });
            }
        }
    }
}

// ── Navigations ──────────────────────────────────────────────────────────────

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

// ── Certificate errors ───────────────────────────────────────────────────────

thread_local! {
    static CERTS: RefCell<HashMap<u64, Callback>> = RefCell::new(HashMap::new());
}

/// The certificate a site presented.
#[derive(Clone, Debug, Default)]
pub struct Certificate {
    pub subject: String,
    pub issuer: String,
    /// Unix seconds.
    pub valid_from: i64,
    pub valid_to: i64,
    /// The certificate itself (DER), e.g. for a fingerprint.
    pub der: Vec<u8>,
}

/// Microseconds since 1601 (Chromium's base::Time) → Unix seconds.
fn unix_secs(t: Basetime) -> i64 {
    if t.val == 0 {
        0
    } else {
        t.val / 1_000_000 - 11_644_473_600
    }
}

fn certificate_of(c: &X509Certificate) -> Certificate {
    let name = |p: Option<X509CertPrincipal>| p.map(|p| us(&p.display_name())).unwrap_or_default();
    let der = c
        .derencoded()
        .map(|b| {
            let mut v = vec![0u8; b.size()];
            let n = b.data(Some(&mut v), 0);
            v.truncate(n);
            v
        })
        .unwrap_or_default();
    Certificate { subject: name(c.subject()), issuer: name(c.issuer()), valid_from: unix_secs(c.valid_start()), valid_to: unix_secs(c.valid_expiry()), der }
}

/// Chromium's name for a certificate error code (net/base/net_error_list.h).
pub fn cert_error_name(code: i32) -> &'static str {
    match code {
        -200 => "net::ERR_CERT_COMMON_NAME_INVALID",
        -201 => "net::ERR_CERT_DATE_INVALID",
        -202 => "net::ERR_CERT_AUTHORITY_INVALID",
        -203 => "net::ERR_CERT_CONTAINS_ERRORS",
        -204 => "net::ERR_CERT_NO_REVOCATION_MECHANISM",
        -205 => "net::ERR_CERT_UNABLE_TO_CHECK_REVOCATION",
        -206 => "net::ERR_CERT_REVOKED",
        -207 => "net::ERR_CERT_INVALID",
        -208 => "net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM",
        -210 => "net::ERR_CERT_NON_UNIQUE_NAME",
        -211 => "net::ERR_CERT_WEAK_KEY",
        -212 => "net::ERR_CERT_NAME_CONSTRAINT_VIOLATION",
        -213 => "net::ERR_CERT_VALIDITY_TOO_LONG",
        -214 => "net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED",
        -217 => "net::ERR_CERT_KNOWN_INTERCEPTION_BLOCKED",
        -219 => "net::ERR_CERT_SELF_SIGNED_LOCAL_NETWORK",
        _ => "net::ERR_CERT_INVALID",
    }
}

/// Answer certificate error `id`: load anyway, or cancel the load.
pub fn certificate_answer(id: u64, allow: bool) -> bool {
    let Some(cb) = CERTS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    if allow {
        cb.cont()
    } else {
        cb.cancel()
    }
    true
}

// ── Network requests ─────────────────────────────────────────────────────────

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
