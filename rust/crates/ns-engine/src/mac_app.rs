//! The macOS application around the engine. Written but untested — there
//! is no macOS build yet (see ROADMAP "Other operating systems").
//!
//! - CEF requires the `NSApplication` to implement its `CefAppProtocol`
//!   (`isHandlingSendEvent` / `setHandlingSendEvent:`, with `sendEvent:`
//!   marking the event being handled) before it initializes: a subclass,
//!   `NorthstarApplication`, made at run time here.
//! - Its `terminate:` (the app menu's Quit, Cmd+Q, logging out) asks the
//!   shell to quit ([`AppEvent::Quit`]) instead of ending the process under
//!   the engine; the shell's orderly quit stops the loop.
//! - Its delegate reopens a window when the Dock icon is clicked with none
//!   open ([`AppEvent::Reopen`]: the app keeps running with no window, as
//!   Mac apps do), and hands over links and files the system opens with it
//!   (`application:openURLs:`, [`AppEvent::Open`]).
//! - The main menu: the app menu (About, Hide, Quit), Edit (the standard
//!   responder actions, so Cmd+C/V/X/A/Z work in pages and fields) and Window.
//! - Two- and three-finger swipes between pages ([`AppEvent::Swipe`]).
//! - The camera and microphone's system permission ([`media_access`]).
//!
//! Events go to the shell as [`crate::Event::User`] holding an [`AppEvent`].

use std::ffi::CStr;

use block2::RcBlock;
use objc2::{
    class, msg_send,
    runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel},
    sel,
};

/// What the application asks of the shell.
#[derive(Debug, Clone)]
pub enum AppEvent {
    /// Quit (menu, Cmd+Q, log out): save and close everything.
    Quit,
    /// The Dock icon was clicked and no window is open.
    Reopen,
    /// Links or files to open, as on a second launch.
    Open(Vec<String>),
    /// A swipe between pages: true = back.
    Swipe(bool),
}

fn emit(e: AppEvent) {
    crate::emit(crate::Event::User(Box::new(e)));
}

/// Make `NorthstarApplication` the shared application and give it its
/// delegate, menu and swipe monitor. Before CEF initializes, browser
/// process only.
pub(crate) fn init() {
    // SAFETY: Objective-C runtime calls on the main thread before any
    // NSApplication exists; every selector matches its signature.
    unsafe {
        let app_class = application_class();
        let app: *mut AnyObject = msg_send![app_class, sharedApplication];
        let delegate: *mut AnyObject = msg_send![delegate_class(), new];
        let _: () = msg_send![app, setDelegate: delegate];
        // A regular app: Dock icon and menu bar.
        let _: Bool = msg_send![app, setActivationPolicy: 0isize];
        let _: () = msg_send![app, setMainMenu: main_menu()];
        swipe_monitor();
    }
}

const HANDLING: &CStr = c"nsHandlingSendEvent";

unsafe fn application_class() -> &'static AnyClass {
    if let Some(c) = AnyClass::get(c"NorthstarApplication") {
        return c;
    }
    let mut b = ClassBuilder::new(c"NorthstarApplication", class!(NSApplication)).expect("NorthstarApplication is new");
    b.add_ivar::<Bool>(HANDLING);

    unsafe extern "C-unwind" fn is_handling(this: &AnyObject, _: Sel) -> Bool {
        let ivar = this.class().instance_variable(HANDLING).expect("ivar");
        *ivar.load::<Bool>(this)
    }
    unsafe extern "C-unwind" fn set_handling(this: &mut AnyObject, _: Sel, v: Bool) {
        let ivar = this.class().instance_variable(HANDLING).expect("ivar");
        *ivar.load_mut::<Bool>(this) = v;
    }
    unsafe extern "C-unwind" fn send_event(this: &mut AnyObject, _: Sel, event: *mut AnyObject) {
        let was = is_handling(this, sel!(isHandlingSendEvent));
        set_handling(this, sel!(setHandlingSendEvent:), Bool::YES);
        let _: () = msg_send![super(this, class!(NSApplication)), sendEvent: event];
        set_handling(this, sel!(setHandlingSendEvent:), was);
    }
    unsafe extern "C-unwind" fn terminate(_this: &AnyObject, _: Sel, _sender: *mut AnyObject) {
        emit(AppEvent::Quit);
    }
    b.add_method(sel!(isHandlingSendEvent), is_handling as unsafe extern "C-unwind" fn(_, _) -> _);
    b.add_method(sel!(setHandlingSendEvent:), set_handling as unsafe extern "C-unwind" fn(_, _, _));
    b.add_method(sel!(sendEvent:), send_event as unsafe extern "C-unwind" fn(_, _, _));
    b.add_method(sel!(terminate:), terminate as unsafe extern "C-unwind" fn(_, _, _));
    b.register()
}

unsafe fn delegate_class() -> &'static AnyClass {
    if let Some(c) = AnyClass::get(c"NorthstarAppDelegate") {
        return c;
    }
    let mut b = ClassBuilder::new(c"NorthstarAppDelegate", class!(NSObject)).expect("NorthstarAppDelegate is new");

    unsafe extern "C-unwind" fn reopen(_this: &AnyObject, _: Sel, _app: *mut AnyObject, visible: Bool) -> Bool {
        if !visible.as_bool() {
            emit(AppEvent::Reopen);
        }
        Bool::YES
    }
    unsafe extern "C-unwind" fn open_urls(_this: &AnyObject, _: Sel, _app: *mut AnyObject, urls: *mut AnyObject) {
        let n: usize = msg_send![urls, count];
        let mut out = Vec::with_capacity(n);
        for i in 0..n {
            let url: *mut AnyObject = msg_send![urls, objectAtIndex: i];
            // A file URL opens as its path (as a file on the command line would).
            let is_file: Bool = msg_send![url, isFileURL];
            let s: *mut AnyObject = if is_file.as_bool() { msg_send![url, path] } else { msg_send![url, absoluteString] };
            if let Some(s) = ns_string(s) {
                out.push(s);
            }
        }
        if !out.is_empty() {
            emit(AppEvent::Open(out));
        }
    }
    // Quit only through the shell (terminate: above): never NSTerminateNow.
    unsafe extern "C-unwind" fn should_terminate(_this: &AnyObject, _: Sel, _app: *mut AnyObject) -> usize {
        emit(AppEvent::Quit);
        0 // NSTerminateCancel
    }
    b.add_method(sel!(applicationShouldHandleReopen:hasVisibleWindows:), reopen as unsafe extern "C-unwind" fn(_, _, _, _) -> _);
    b.add_method(sel!(application:openURLs:), open_urls as unsafe extern "C-unwind" fn(_, _, _, _));
    b.add_method(sel!(applicationShouldTerminate:), should_terminate as unsafe extern "C-unwind" fn(_, _, _) -> _);
    b.register()
}

/// An `NSString*` as a Rust string.
unsafe fn ns_string(s: *mut AnyObject) -> Option<String> {
    if s.is_null() {
        return None;
    }
    let p: *const std::ffi::c_char = msg_send![s, UTF8String];
    (!p.is_null()).then(|| CStr::from_ptr(p).to_string_lossy().into_owned())
}

unsafe fn ns_str(s: &str) -> *mut AnyObject {
    let c = std::ffi::CString::new(s).unwrap_or_default();
    msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()]
}

/// A menu item: `title`, `action` (to the first responder), key equivalent
/// `key` with Command (plus `extra` modifier flags).
unsafe fn item(title: &str, action: Sel, key: &str, extra: usize) -> *mut AnyObject {
    let it: *mut AnyObject = msg_send![class!(NSMenuItem), alloc];
    let it: *mut AnyObject = msg_send![it, initWithTitle: ns_str(title), action: action, keyEquivalent: ns_str(key)];
    if !key.is_empty() && extra != 0 {
        const COMMAND: usize = 1 << 20;
        let _: () = msg_send![it, setKeyEquivalentModifierMask: COMMAND | extra];
    }
    it
}

unsafe fn submenu(title: &str, items: &[*mut AnyObject]) -> *mut AnyObject {
    let menu: *mut AnyObject = msg_send![class!(NSMenu), alloc];
    let menu: *mut AnyObject = msg_send![menu, initWithTitle: ns_str(title)];
    for it in items {
        let _: () = msg_send![menu, addItem: *it];
    }
    let top: *mut AnyObject = msg_send![class!(NSMenuItem), alloc];
    let top: *mut AnyObject = msg_send![top, initWithTitle: ns_str(title), action: None::<Sel>, keyEquivalent: ns_str("")];
    let _: () = msg_send![top, setSubmenu: menu];
    top
}

unsafe fn separator() -> *mut AnyObject {
    msg_send![class!(NSMenuItem), separatorItem]
}

unsafe fn main_menu() -> *mut AnyObject {
    const OPTION: usize = 1 << 19;
    const SHIFT: usize = 1 << 17;
    let bar: *mut AnyObject = msg_send![class!(NSMenu), new];
    let app = submenu(
        "Northstar",
        &[
            item("About Northstar", sel!(orderFrontStandardAboutPanel:), "", 0),
            separator(),
            item("Hide Northstar", sel!(hide:), "h", 0),
            item("Hide Others", sel!(hideOtherApplications:), "h", OPTION),
            item("Show All", sel!(unhideAllApplications:), "", 0),
            separator(),
            item("Quit Northstar", sel!(terminate:), "q", 0),
        ],
    );
    let edit = submenu(
        "Edit",
        &[
            item("Undo", sel!(undo:), "z", 0),
            item("Redo", sel!(redo:), "z", SHIFT),
            separator(),
            item("Cut", sel!(cut:), "x", 0),
            item("Copy", sel!(copy:), "c", 0),
            item("Paste", sel!(paste:), "v", 0),
            item("Select All", sel!(selectAll:), "a", 0),
        ],
    );
    let window = submenu("Window", &[item("Minimize", sel!(performMiniaturize:), "m", 0), item("Zoom", sel!(performZoom:), "", 0)]);
    for m in [app, edit, window] {
        let _: () = msg_send![bar, addItem: m];
    }
    bar
}

/// Swipes between pages (System Settings › Trackpad › "Swipe between
/// pages"): `NSEventTypeSwipe`, whose `deltaX` is +1 for a swipe to the
/// right (back) and -1 to the left (forward). The event goes on to the page.
unsafe fn swipe_monitor() {
    const SWIPE_MASK: u64 = 1 << 31;
    let block = RcBlock::new(|event: *mut AnyObject| -> *mut AnyObject {
        // SAFETY: AppKit hands a live NSEvent.
        let dx: f64 = unsafe { msg_send![event, deltaX] };
        if dx != 0.0 {
            emit(AppEvent::Swipe(dx > 0.0));
        }
        event
    });
    let monitor: *mut AnyObject = msg_send![class!(NSEvent), addLocalMonitorForEventsMatchingMask: SWIPE_MASK, handler: &*block];
    if monitor.is_null() {
        log::warn!("engine: no swipe monitor");
    }
    // The monitor lives as long as the app.
    std::mem::forget(block);
}

/// The system's camera or microphone permission for this app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaAccess {
    Granted,
    /// Denied by the user or restricted by policy: pages get no device
    /// even when the site is allowed (System Settings › Privacy).
    Denied,
    /// Not asked yet: [`request_media_access`] shows the system's prompt.
    Undetermined,
}

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVMediaTypeVideo: *mut AnyObject;
    static AVMediaTypeAudio: *mut AnyObject;
}

pub fn media_access(video: bool) -> MediaAccess {
    // SAFETY: AVFoundation's constants and a class method.
    let status: isize = unsafe {
        let kind = if video { AVMediaTypeVideo } else { AVMediaTypeAudio };
        msg_send![class!(AVCaptureDevice), authorizationStatusForMediaType: kind]
    };
    match status {
        3 => MediaAccess::Granted,
        0 => MediaAccess::Undetermined,
        _ => MediaAccess::Denied,
    }
}

/// Show the system's prompt for the camera or microphone (once per app;
/// macOS remembers the answer).
pub fn request_media_access(video: bool) {
    let done = RcBlock::new(move |granted: Bool| {
        log::info!("engine: the system {} the {}", if granted.as_bool() { "allowed" } else { "refused" }, if video { "camera" } else { "microphone" });
    });
    // SAFETY: as above; AppKit copies the block.
    unsafe {
        let kind = if video { AVMediaTypeVideo } else { AVMediaTypeAudio };
        let _: () = msg_send![class!(AVCaptureDevice), requestAccessForMediaType: kind, completionHandler: &*done];
    }
}
