//! WebView2 COM wiring for the panels area: downloads, permission requests,
//! the page context menu, find in page, previews, cookies and the clipboard.
//!
//! Handlers only collect data and post a `UserEvent::Feature("panels", …)`;
//! the live COM objects a later decision needs (a download operation, a
//! deferred permission or menu request) wait in thread-locals keyed by id.
//! WebView2 calls back on the UI thread, which is also the event loop's
//! thread, so the maps are only ever touched from one thread.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use webview2_com::{
    take_pwstr, BytesReceivedChangedEventHandler, CallDevToolsProtocolMethodCompletedHandler,
    CapturePreviewCompletedHandler, ContextMenuRequestedEventHandler, DownloadStartingEventHandler,
    FindActiveMatchIndexChangedEventHandler, FindMatchCountChangedEventHandler, FindStartCompletedHandler,
    GetCookiesCompletedHandler, Microsoft::Web::WebView2::Win32::*, PermissionRequestedEventHandler,
    StateChangedEventHandler,
};
use windows::{
    core::{Interface, BOOL, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{GlobalFree, HANDLE, HGLOBAL, POINT},
        System::{
            Com::{StructuredStorage::CreateStreamOnHGlobal, IStream, STREAM_SEEK_SET},
            DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
        },
        UI::{
            Shell::{FOLDERID_Downloads, SHGetKnownFolderPath, ShellExecuteW, KNOWN_FOLDER_FLAG},
            WindowsAndMessaging::SW_SHOWNORMAL,
        },
    },
};
use wry::{WebView, WebViewExtWindows};

use super::util;
use crate::{
    app::{post, Proxy},
    event::UserEvent,
};

fn send(p: &Proxy, kind: &str, data: Value) {
    post(p, UserEvent::Feature("panels", kind.to_string(), data));
}

thread_local! {
    static NEXT: Cell<u64> = const { Cell::new(1) };
    static DOWNLOADS: RefCell<HashMap<u64, ICoreWebView2DownloadOperation>> = RefCell::new(HashMap::new());
    /// Tabs whose next download is a "Save … as…": it asks where to save.
    static PROMPT: RefCell<std::collections::HashSet<(u32, u32)>> = RefCell::new(Default::default());
    /// Downloads held (deferred) while their Save dialog is open.
    static SAVE_AS: RefCell<HashMap<u64, (ICoreWebView2DownloadStartingEventArgs, ICoreWebView2Deferral, u32, u32)>> = RefCell::new(HashMap::new());
    static MENUS: RefCell<HashMap<u64, (ICoreWebView2ContextMenuRequestedEventArgs, ICoreWebView2Deferral)>> = RefCell::new(HashMap::new());
    static PERMS: RefCell<HashMap<u64, (ICoreWebView2PermissionRequestedEventArgs, ICoreWebView2Deferral)>> = RefCell::new(HashMap::new());
}

fn next_id() -> u64 {
    NEXT.with(|n| {
        let v = n.get();
        n.set(v + 1);
        v
    })
}

fn pw(f: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut p = PWSTR::null();
    if f(&mut p).is_ok() && !p.is_null() {
        take_pwstr(p)
    } else {
        String::new()
    }
}

fn flag(f: impl FnOnce(*mut BOOL) -> windows::core::Result<()>) -> bool {
    let mut b = BOOL::default();
    f(&mut b).is_ok() && b.as_bool()
}

/// The user's Downloads folder (falls back to %USERPROFILE%\Downloads).
pub fn downloads_dir() -> PathBuf {
    unsafe {
        if let Ok(p) = SHGetKnownFolderPath(&FOLDERID_Downloads, KNOWN_FOLDER_FLAG(0), None) {
            let s = take_pwstr(p);
            if !s.is_empty() {
                return PathBuf::from(s);
            }
        }
    }
    std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join("Downloads")).unwrap_or_else(std::env::temp_dir)
}

// ── Tab hooks ────────────────────────────────────────────────────────────────

/// Every hook a tab view needs. Each one is independent: a runtime too old
/// for one interface still gets the others.
pub fn attach_tab(view: &WebView, w: u32, i: u32, proxy: Proxy) {
    let wv = view.webview();
    if let Err(e) = unsafe { attach_downloads(&wv, w, i, proxy.clone()) } {
        log::warn!("panels: download hook: {e}");
    }
    if let Err(e) = unsafe { attach_permissions(&wv, w, i, proxy.clone()) } {
        log::warn!("panels: permission hook: {e}");
    }
    if let Err(e) = unsafe { attach_context_menu(&wv, w, i, proxy.clone()) } {
        log::warn!("panels: context menu hook: {e}");
    }
    if let Err(e) = unsafe { attach_find(&wv, w, i, proxy) } {
        log::debug!("panels: find hook: {e}");
    }
}

unsafe fn attach_downloads(wv: &ICoreWebView2, w: u32, i: u32, proxy: Proxy) -> windows::core::Result<()> {
    let wv4 = wv.cast::<ICoreWebView2_4>()?;
    let mut token = 0i64;
    wv4.add_DownloadStarting(
        &DownloadStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            if let Err(e) = download_starting(&args, w, i, &proxy) {
                log::warn!("panels: download start: {e}");
            }
            Ok(())
        })),
        &mut token,
    )
}

fn state_name(op: &ICoreWebView2DownloadOperation) -> &'static str {
    unsafe {
        let mut st = COREWEBVIEW2_DOWNLOAD_STATE::default();
        if op.State(&mut st).is_err() {
            return "interrupted";
        }
        if st == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
            "completed"
        } else if st == COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS {
            "progressing"
        } else {
            let mut r = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON::default();
            let _ = op.InterruptReason(&mut r);
            if r == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED {
                "cancelled"
            } else {
                "interrupted"
            }
        }
    }
}

/// The next download from tab (w, i) asks where to save (Save link/image/page as…).
pub fn prompt_next(w: u32, i: u32) {
    PROMPT.with(|s| s.borrow_mut().insert((w, i)));
}

unsafe fn download_starting(args: &ICoreWebView2DownloadStartingEventArgs, w: u32, i: u32, p: &Proxy) -> windows::core::Result<()> {
    let suggested = pw(|x| args.ResultFilePath(x));
    let name = Path::new(&suggested).file_name().and_then(|n| n.to_str()).unwrap_or("download").to_string();
    let dir = downloads_dir();
    if PROMPT.with(|s| s.borrow_mut().remove(&(w, i))) {
        // The engine may have asked already (its path is then the user's
        // choice, outside the default folder): keep it, ask nothing more.
        if Path::new(&suggested).parent().is_some_and(|d| d != dir.as_path()) {
            return begin_download(args, w, i, p, PathBuf::from(&suggested));
        }
        // Hold the download while the Save dialog is up (save_as_answer).
        let deferral = args.GetDeferral()?;
        let key = next_id();
        SAVE_AS.with(|m| m.borrow_mut().insert(key, (args.clone(), deferral, w, i)));
        send(p, "save-as", json!({"key": key, "w": w, "dir": dir, "name": name}));
        return Ok(());
    }
    let path = util::unique_path(&dir, &name, |p| p.exists());
    begin_download(args, w, i, p, path)
}

/// The Save dialog answered: start the held download there, or cancel it.
pub fn save_as_answer(key: u64, chosen: Option<PathBuf>, p: &Proxy) {
    let Some((args, deferral, w, i)) = SAVE_AS.with(|m| m.borrow_mut().remove(&key)) else { return };
    unsafe {
        let r = match chosen {
            Some(path) => begin_download(&args, w, i, p, path),
            None => args.SetCancel(true),
        };
        if let Err(e) = r {
            log::warn!("panels: save as: {e}");
        }
        if let Err(e) = deferral.Complete() {
            log::warn!("panels: save as: {e}");
        }
    }
}

unsafe fn begin_download(args: &ICoreWebView2DownloadStartingEventArgs, w: u32, i: u32, p: &Proxy, path: PathBuf) -> windows::core::Result<()> {
    let op = args.DownloadOperation()?;
    let uri = pw(|x| op.Uri(x));
    args.SetResultFilePath(&HSTRING::from(path.as_os_str()))?;
    // Our panel replaces the engine's download flyout.
    args.SetHandled(true)?;
    let mut total = 0i64;
    let _ = op.TotalBytesToReceive(&mut total);
    let id = next_id();
    let mut token = 0i64;
    {
        let p = p.clone();
        let mut last = Instant::now() - Duration::from_secs(1);
        op.add_BytesReceivedChanged(
            &BytesReceivedChangedEventHandler::create(Box::new(move |op, _| {
                let Some(op) = op else { return Ok(()) };
                if last.elapsed() < Duration::from_millis(200) {
                    return Ok(());
                }
                last = Instant::now();
                let (mut r, mut t) = (0i64, 0i64);
                let _ = op.BytesReceived(&mut r);
                let _ = op.TotalBytesToReceive(&mut t);
                send(&p, "dl-progress", json!({"id": id, "received": r, "total": t}));
                Ok(())
            })),
            &mut token,
        )?;
    }
    {
        let p = p.clone();
        op.add_StateChanged(
            &StateChangedEventHandler::create(Box::new(move |op, _| {
                let Some(op) = op else { return Ok(()) };
                let (mut r, mut t) = (0i64, 0i64);
                let _ = op.BytesReceived(&mut r);
                let _ = op.TotalBytesToReceive(&mut t);
                let path = pw(|x| op.ResultFilePath(x));
                send(&p, "dl-state", json!({"id": id, "state": state_name(&op), "received": r, "total": t, "path": path}));
                Ok(())
            })),
            &mut token,
        )?;
    }
    DOWNLOADS.with(|m| m.borrow_mut().insert(id, op));
    send(p, "dl-start", json!({"id": id, "w": w, "i": i, "url": uri, "path": path.to_string_lossy(), "total": total}));
    Ok(())
}

/// cancel | pause | resume a live download. False when it is gone.
pub fn download_op(id: u64, action: &str) -> bool {
    DOWNLOADS.with(|m| {
        let m = m.borrow();
        let Some(op) = m.get(&id) else { return false };
        let r = unsafe {
            match action {
                "cancel" => op.Cancel(),
                "pause" => op.Pause(),
                _ => {
                    let mut can = BOOL::default();
                    let _ = op.CanResume(&mut can);
                    if can.as_bool() {
                        op.Resume()
                    } else {
                        return false;
                    }
                }
            }
        };
        if let Err(e) = &r {
            log::warn!("panels: download {action}: {e}");
        }
        r.is_ok()
    })
}

pub fn download_forget(id: u64) {
    DOWNLOADS.with(|m| m.borrow_mut().remove(&id));
}

// ── Permissions ──────────────────────────────────────────────────────────────

fn permission_name(k: COREWEBVIEW2_PERMISSION_KIND) -> &'static str {
    match k {
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE => "microphone",
        COREWEBVIEW2_PERMISSION_KIND_CAMERA => "camera",
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => "location",
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS => "notifications",
        COREWEBVIEW2_PERMISSION_KIND_OTHER_SENSORS => "sensors",
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ => "clipboard-read",
        COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS => "automatic-downloads",
        COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE => "file-system",
        COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY => "autoplay",
        COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS => "local-fonts",
        COREWEBVIEW2_PERMISSION_KIND_MIDI_SYSTEM_EXCLUSIVE_MESSAGES => "midi",
        COREWEBVIEW2_PERMISSION_KIND_WINDOW_MANAGEMENT => "window-management",
        _ => "other",
    }
}

unsafe fn attach_permissions(wv: &ICoreWebView2, w: u32, i: u32, proxy: Proxy) -> windows::core::Result<()> {
    let mut token = 0i64;
    wv.add_PermissionRequested(
        &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            let uri = pw(|x| args.Uri(x));
            // We keep the decisions (site-permissions.dat); the engine must not.
            if let Ok(a3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                let _ = a3.SetSavesInProfile(false);
            }
            if let Ok(a2) = args.cast::<ICoreWebView2PermissionRequestedEventArgs2>() {
                let _ = a2.SetHandled(true);
            }
            let deferral = args.GetDeferral()?;
            let id = next_id();
            PERMS.with(|m| m.borrow_mut().insert(id, (args.clone(), deferral)));
            send(&proxy, "perm-request", json!({"id": id, "w": w, "i": i, "uri": uri, "kind": permission_name(kind)}));
            Ok(())
        })),
        &mut token,
    )
}

/// Answer a deferred permission request. False when it was already answered.
pub fn permission_finish(id: u64, allow: bool) -> bool {
    let Some((args, deferral)) = PERMS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    unsafe {
        let st = if allow { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY };
        if let Err(e) = args.SetState(st) {
            log::debug!("panels: permission state: {e}");
        }
        if let Err(e) = deferral.Complete() {
            log::debug!("panels: permission complete: {e}");
        }
    }
    true
}

// ── Context menu ─────────────────────────────────────────────────────────────

unsafe fn attach_context_menu(wv: &ICoreWebView2, w: u32, i: u32, proxy: Proxy) -> windows::core::Result<()> {
    let wv11 = wv.cast::<ICoreWebView2_11>()?;
    let mut token = 0i64;
    wv11.add_ContextMenuRequested(
        &ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let target = args.ContextMenuTarget()?;
            let mut kind = COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND::default();
            let _ = target.Kind(&mut kind);
            let media = match kind {
                COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE => "image",
                COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_VIDEO => "video",
                COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_AUDIO => "audio",
                _ => "",
            };
            let opt = |has: bool, s: String| if has { Value::String(s) } else { Value::Null };
            let link = opt(flag(|b| target.HasLinkUri(b)), pw(|x| target.LinkUri(x)));
            let link_text = opt(flag(|b| target.HasLinkText(b)), pw(|x| target.LinkText(x)));
            let src = opt(flag(|b| target.HasSourceUri(b)), pw(|x| target.SourceUri(x)));
            let selection = opt(flag(|b| target.HasSelection(b)), pw(|x| target.SelectionText(x)));
            let editable = flag(|b| target.IsEditable(b));
            let page = pw(|x| target.PageUri(x));
            let mut pt = POINT::default();
            let _ = args.Location(&mut pt);
            let mut native = Vec::new();
            if let Ok(items) = args.MenuItems() {
                let mut n = 0u32;
                let _ = items.Count(&mut n);
                for k in 0..n {
                    let Ok(item) = items.GetValueAtIndex(k) else { continue };
                    let name = pw(|x| item.Name(x));
                    let mut cmd = 0i32;
                    let _ = item.CommandId(&mut cmd);
                    let enabled = flag(|b| item.IsEnabled(b));
                    if !name.is_empty() {
                        native.push(json!([name, cmd, enabled]));
                    }
                }
            }
            // Our overlay menu replaces the engine's.
            args.SetHandled(true)?;
            let deferral = args.GetDeferral()?;
            let id = next_id();
            MENUS.with(|m| m.borrow_mut().insert(id, (args.clone(), deferral)));
            send(
                &proxy,
                "ctx-request",
                json!({
                    "id": id, "w": w, "i": i, "x": pt.x, "y": pt.y, "media": media, "link": link,
                    "linkText": link_text, "src": src, "selection": selection, "editable": editable,
                    "page": page, "native": native,
                }),
            );
            Ok(())
        })),
        &mut token,
    )
}

/// Close a deferred menu request, running engine command `cmd` if given.
pub fn menu_finish(id: u64, cmd: Option<i32>) {
    let Some((args, deferral)) = MENUS.with(|m| m.borrow_mut().remove(&id)) else { return };
    unsafe {
        if let Some(c) = cmd {
            if let Err(e) = args.SetSelectedCommandId(c) {
                log::warn!("panels: menu command {c}: {e}");
            }
        }
        if let Err(e) = deferral.Complete() {
            log::debug!("panels: menu complete: {e}");
        }
    }
}

// ── Find in page ─────────────────────────────────────────────────────────────

fn find_counts(f: &ICoreWebView2Find) -> (i32, i32) {
    let (mut a, mut c) = (0i32, 0i32);
    unsafe {
        let _ = f.ActiveMatchIndex(&mut a);
        let _ = f.MatchCount(&mut c);
    }
    (a, c)
}

unsafe fn attach_find(wv: &ICoreWebView2, w: u32, i: u32, proxy: Proxy) -> windows::core::Result<()> {
    let find = wv.cast::<ICoreWebView2_28>()?.Find()?;
    let mut token = 0i64;
    {
        let p = proxy.clone();
        find.add_MatchCountChanged(
            &FindMatchCountChangedEventHandler::create(Box::new(move |f, _| {
                if let Some(f) = f {
                    let (a, c) = find_counts(&f);
                    send(&p, "find-result", json!({"w": w, "i": i, "active": a, "count": c}));
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    find.add_ActiveMatchIndexChanged(
        &FindActiveMatchIndexChangedEventHandler::create(Box::new(move |f, _| {
            if let Some(f) = f {
                let (a, c) = find_counts(&f);
                send(&proxy, "find-result", json!({"w": w, "i": i, "active": a, "count": c}));
            }
            Ok(())
        })),
        &mut token,
    )
}

/// True when the engine's find API is available on this view.
pub fn find_native(view: &WebView) -> bool {
    view.webview().cast::<ICoreWebView2_28>().is_ok() && view.environment().cast::<ICoreWebView2Environment15>().is_ok()
}

pub fn find_start(view: &WebView, term: &str) -> bool {
    let run = || -> windows::core::Result<()> {
        unsafe {
            let find = view.webview().cast::<ICoreWebView2_28>()?.Find()?;
            let opts = view.environment().cast::<ICoreWebView2Environment15>()?.CreateFindOptions()?;
            opts.SetFindTerm(&HSTRING::from(term))?;
            opts.SetSuppressDefaultFindDialog(true)?;
            opts.SetShouldHighlightAllMatches(true)?;
            opts.SetIsCaseSensitive(false)?;
            find.Start(
                &opts,
                &FindStartCompletedHandler::create(Box::new(|hr| {
                    if let Err(e) = hr {
                        log::debug!("panels: find start: {e}");
                    }
                    Ok(())
                })),
            )
        }
    };
    match run() {
        Ok(()) => true,
        Err(e) => {
            log::warn!("panels: find: {e}");
            false
        }
    }
}

/// next | previous | stop.
pub fn find_step(view: &WebView, what: &str) {
    let r = (|| -> windows::core::Result<()> {
        unsafe {
            let find = view.webview().cast::<ICoreWebView2_28>()?.Find()?;
            match what {
                "next" => find.FindNext(),
                "previous" => find.FindPrevious(),
                _ => find.Stop(),
            }
        }
    })();
    if let Err(e) = r {
        log::debug!("panels: find {what}: {e}");
    }
}

// ── Previews, cookies, site data ─────────────────────────────────────────────

fn read_all(stream: &IStream) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16384];
    unsafe {
        let _ = stream.Seek(0, STREAM_SEEK_SET, None);
        loop {
            let mut read = 0u32;
            let hr = stream.Read(buf.as_mut_ptr() as _, buf.len() as u32, Some(&mut read));
            if hr.is_err() || read == 0 {
                break;
            }
            out.extend_from_slice(&buf[..read as usize]);
            if out.len() > 4 * 1024 * 1024 {
                break;
            }
        }
    }
    out
}

/// Capture a tab's page as a JPEG data URL → `thumb` {w,i,url,data}.
pub fn capture(view: &WebView, proxy: Proxy, w: u32, i: u32, url: String) {
    let r = (|| -> windows::core::Result<()> {
        unsafe {
            let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
            let s2 = stream.clone();
            view.webview().CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                &stream,
                &CapturePreviewCompletedHandler::create(Box::new(move |hr| {
                    if hr.is_ok() {
                        let bytes = read_all(&s2);
                        if bytes.len() > 64 {
                            let data = format!("data:image/jpeg;base64,{}", util::b64(&bytes));
                            send(&proxy, "thumb", json!({"w": w, "i": i, "url": url, "data": data}));
                        }
                    }
                    Ok(())
                })),
            )
        }
    })();
    if let Err(e) = r {
        log::debug!("panels: capture: {e}");
    }
}

/// Count the cookies belonging to `site` (eTLD+1) → `site-cookies` {w,count}.
pub fn cookie_count(view: &WebView, site: String, proxy: Proxy, w: u32) {
    let p2 = proxy.clone();
    let r = (|| -> windows::core::Result<()> {
        unsafe {
            let cm = view.webview().cast::<ICoreWebView2_2>()?.CookieManager()?;
            cm.GetCookies(
                PCWSTR::null(),
                &GetCookiesCompletedHandler::create(Box::new(move |hr, list| {
                    let mut count = 0u32;
                    if let (true, Some(list)) = (hr.is_ok(), list) {
                        let mut n = 0u32;
                        let _ = list.Count(&mut n);
                        for k in 0..n {
                            let Ok(c) = list.GetValueAtIndex(k) else { continue };
                            let d = pw(|x| c.Domain(x));
                            let d = d.trim_start_matches('.');
                            if d == site || d.ends_with(&format!(".{site}")) {
                                count += 1;
                            }
                        }
                    }
                    send(&p2, "site-cookies", json!({"w": w, "count": count}));
                    Ok(())
                })),
            )
        }
    })();
    if let Err(e) = r {
        log::warn!("panels: cookies: {e}");
        send(&proxy, "site-cookies", json!({"w": w, "count": 0}));
    }
}

/// Clear cookies and storage for one origin (Storage.clearDataForOrigin).
pub fn clear_site_data(view: &WebView, origin: &str) -> bool {
    let params = json!({"origin": origin, "storageTypes": "all"}).to_string();
    let r = unsafe {
        view.webview().CallDevToolsProtocolMethod(
            &HSTRING::from("Storage.clearDataForOrigin"),
            &HSTRING::from(params),
            &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|hr, _| {
                if let Err(e) = hr {
                    log::warn!("panels: clear site data: {e}");
                }
                Ok(())
            })),
        )
    };
    if let Err(e) = &r {
        log::warn!("panels: clear site data: {e}");
    }
    r.is_ok()
}

// ── OS helpers ───────────────────────────────────────────────────────────────

pub fn clipboard_write(text: &str) -> bool {
    const CF_UNICODETEXT: u32 = 13;
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        if let Err(e) = OpenClipboard(None) {
            log::warn!("panels: clipboard: {e}");
            return false;
        }
        let r = (|| -> windows::core::Result<()> {
            EmptyClipboard()?;
            let h = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2)?;
            let p = GlobalLock(h) as *mut u16;
            if p.is_null() {
                let _ = GlobalFree(Some(h));
                return Err(windows::core::Error::from_thread());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), p, wide.len());
            let _ = GlobalUnlock(h);
            if let Err(e) = SetClipboardData(CF_UNICODETEXT, Some(HANDLE(h.0))) {
                let _ = GlobalFree(Some(h));
                return Err(e);
            }
            Ok(())
        })();
        let _ = CloseClipboard();
        if let Err(e) = &r {
            log::warn!("panels: clipboard: {e}");
        }
        r.is_ok()
    }
}

/// Open a file or folder with its default handler.
pub fn open_path(path: &Path) -> bool {
    let r = unsafe {
        ShellExecuteW(None, &HSTRING::from("open"), &HSTRING::from(path.as_os_str()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL)
    };
    let ok = r.0 as isize > 32;
    if !ok {
        log::warn!("panels: open {}: code {}", path.display(), r.0 as isize);
    }
    ok
}

pub fn show_in_folder(path: &Path) {
    use std::os::windows::process::CommandExt;
    let arg = format!("/select,\"{}\"", path.display());
    if let Err(e) = std::process::Command::new("explorer.exe").raw_arg(arg).spawn() {
        log::warn!("panels: show in folder: {e}");
    }
}
