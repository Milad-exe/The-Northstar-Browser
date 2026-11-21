//! WebView2 events wry does not surface, wired straight onto `ICoreWebView2`.
//!
//! Every handler only forwards a [`UserEvent`]; state lives in the event loop.

use std::sync::Mutex;

use tao::event_loop::EventLoopProxy;
use webview2_com::{
    take_pwstr, AcceleratorKeyPressedEventHandler, CallDevToolsProtocolMethodCompletedHandler, ContainsFullScreenElementChangedEventHandler,
    FaviconChangedEventHandler, GetFaviconCompletedHandler, HistoryChangedEventHandler,
    IsDocumentPlayingAudioChangedEventHandler, Microsoft::Web::WebView2::Win32::*,
    ProcessFailedEventHandler, SourceChangedEventHandler,
};
use windows::{
    core::{Interface, BOOL, HSTRING, PWSTR},
    Win32::{
        Foundation::HWND,
        Graphics::Gdi::{CreateRoundRectRgn, SetWindowRgn},
        System::Com::IStream,
        UI::{
            Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT},
            WindowsAndMessaging::{SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE},
        },
    },
};
use wry::{WebView, WebViewExtWindows};

use crate::{
    event::{Chord, UserEvent},
    ipc::ViewKey,
};

type Proxy = std::sync::Arc<Mutex<EventLoopProxy<UserEvent>>>;

fn post(proxy: &Proxy, ev: UserEvent) {
    let p = proxy.lock().unwrap_or_else(|e| e.into_inner());
    if let Err(e) = p.send_event(ev) {
        log::debug!("wv2: event loop gone: {e}");
    }
}

fn source(wv: &ICoreWebView2) -> String {
    unsafe {
        let mut uri = PWSTR::null();
        if wv.Source(&mut uri).is_ok() {
            take_pwstr(uri)
        } else {
            String::new()
        }
    }
}

fn read_stream(stream: &IStream) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let mut read = 0u32;
        let hr = unsafe { stream.Read(buf.as_mut_ptr() as _, buf.len() as u32, Some(&mut read)) };
        if hr.is_err() || read == 0 {
            break;
        }
        out.extend_from_slice(&buf[..read as usize]);
        if out.len() > 512 * 1024 {
            break;
        }
    }
    out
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

fn key_down(vk: u16) -> bool {
    unsafe { (GetKeyState(vk as i32) as u16 & 0x8000) != 0 }
}

/// Page events for a tab (and the glance / side views that behave like one).
pub fn attach_page(view: &WebView, key: ViewKey, proxy: Proxy) -> windows::core::Result<()> {
    let wv = view.webview();
    let mut token = 0i64;
    unsafe {
        {
            let (p, k) = (proxy.clone(), key.clone());
            wv.add_SourceChanged(
                &SourceChangedEventHandler::create(Box::new(move |s, _| {
                    if let Some(s) = s {
                        post(&p, UserEvent::Source(k.clone(), source(&s)));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        {
            let (p, k) = (proxy.clone(), key.clone());
            wv.add_HistoryChanged(
                &HistoryChangedEventHandler::create(Box::new(move |s, _| {
                    if let Some(s) = s {
                        let (mut b, mut f) = (BOOL::default(), BOOL::default());
                        let _ = s.CanGoBack(&mut b);
                        let _ = s.CanGoForward(&mut f);
                        post(&p, UserEvent::History(k.clone(), b.as_bool(), f.as_bool()));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        {
            let (p, k) = (proxy.clone(), key.clone());
            wv.add_ContainsFullScreenElementChanged(
                &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |s, _| {
                    if let Some(s) = s {
                        let mut b = BOOL::default();
                        let _ = s.ContainsFullScreenElement(&mut b);
                        post(&p, UserEvent::Fullscreen(k.clone(), b.as_bool()));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        {
            let (p, k) = (proxy.clone(), key.clone());
            wv.add_ProcessFailed(
                &ProcessFailedEventHandler::create(Box::new(move |_, _| {
                    post(&p, UserEvent::ProcessFailed(k.clone()));
                    Ok(())
                })),
                &mut token,
            )?;
        }
        if let Ok(wv8) = wv.cast::<ICoreWebView2_8>() {
            let (p, k) = (proxy.clone(), key.clone());
            wv8.add_IsDocumentPlayingAudioChanged(
                &IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |s, _| {
                    if let Some(s) = s.and_then(|s| s.cast::<ICoreWebView2_8>().ok()) {
                        let mut b = BOOL::default();
                        let _ = s.IsDocumentPlayingAudio(&mut b);
                        post(&p, UserEvent::Audio(k.clone(), b.as_bool()));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        if let Ok(wv15) = wv.cast::<ICoreWebView2_15>() {
            let (p, k) = (proxy.clone(), key.clone());
            wv15.add_FaviconChanged(
                &FaviconChangedEventHandler::create(Box::new(move |s, _| {
                    let Some(s) = s.and_then(|s| s.cast::<ICoreWebView2_15>().ok()) else { return Ok(()) };
                    let (p, k) = (p.clone(), k.clone());
                    let _ = s.GetFavicon(
                        COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG,
                        &GetFaviconCompletedHandler::create(Box::new(move |hr, stream| {
                            if hr.is_ok() {
                                if let Some(stream) = stream {
                                    let bytes = read_stream(&stream);
                                    if !bytes.is_empty() {
                                        let url = format!("data:image/png;base64,{}", b64(&bytes));
                                        post(&p, UserEvent::Favicon(k.clone(), url));
                                    }
                                }
                            }
                            Ok(())
                        })),
                    );
                    Ok(())
                })),
                &mut token,
            )?;
        }
    }
    Ok(())
}

/// Browser shortcuts, intercepted before the page sees the key (Electron's
/// before-input-event). `is_shortcut` decides synchronously so the page never
/// receives a key the browser consumed.
pub fn attach_keys(
    view: &WebView,
    key: ViewKey,
    proxy: Proxy,
    is_shortcut: impl Fn(&Chord) -> bool + 'static,
) -> windows::core::Result<()> {
    let controller = view.controller();
    let mut token = 0i64;
    unsafe {
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                    return Ok(());
                }
                let mut vk = 0u32;
                args.VirtualKey(&mut vk)?;
                let chord = Chord {
                    ctrl: key_down(VK_CONTROL.0),
                    shift: key_down(VK_SHIFT.0),
                    alt: key_down(VK_MENU.0),
                    vk,
                };
                if is_shortcut(&chord) {
                    args.SetHandled(true)?;
                    post(&proxy, UserEvent::Shortcut(key.clone(), chord));
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

/// Lift a child view above its siblings (overlays over pages).
pub fn raise(view: &WebView) {
    let hwnd: HWND = view.hwnd();
    unsafe {
        let _ = SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

/// Round a view's corners (the page card, `--card-radius`). A child HWND
/// cannot use CSS radii, so the region is clipped natively.
pub fn round(view: &WebView, width: i32, height: i32, radius: i32, scale: f64) {
    let hwnd: HWND = view.hwnd();
    let (w, h, r) = ((width as f64 * scale) as i32, (height as f64 * scale) as i32, (radius as f64 * scale * 2.0) as i32);
    unsafe {
        let rgn = CreateRoundRectRgn(0, 0, w + 1, h + 1, r, r);
        SetWindowRgn(hwnd, Some(rgn), true);
    }
}

/// Mute / unmute a page.
pub fn set_muted(view: &WebView, muted: bool) {
    if let Ok(wv8) = view.webview().cast::<ICoreWebView2_8>() {
        unsafe {
            let _ = wv8.SetIsMuted(muted);
        }
    }
}

/// Run `js` in the page as though the user had just acted on it
/// (`Runtime.evaluate` with `userGesture`). Picture-in-picture refuses a
/// script without activation; Electron passes `userGesture = true` for the
/// same reason.
pub fn eval_with_gesture(view: &WebView, js: &str) -> bool {
    let params = serde_json::json!({"expression": js, "userGesture": true, "awaitPromise": false}).to_string();
    let r = unsafe {
        view.webview().CallDevToolsProtocolMethod(
            &HSTRING::from("Runtime.evaluate"),
            &HSTRING::from(params),
            &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|hr, _| {
                if let Err(e) = hr {
                    log::warn!("wv2: gesture eval: {e}");
                }
                Ok(())
            })),
        )
    };
    if let Err(e) = &r {
        log::warn!("wv2: gesture eval: {e}");
    }
    r.is_ok()
}

pub fn stop(view: &WebView) {
    unsafe {
        let _ = view.webview().Stop();
    }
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
