//! Smoke runs only: once the run has reported, a fault on the way out is
//! printed — exception, module and offset, and a backtrace — since Chromium's
//! crash reporter is no longer connected by then and leaves nothing (the
//! process just ends with 0xFFFF7003).

#[cfg(windows)]
pub fn arm() {
    use std::sync::Once;
    use windows::Win32::System::Diagnostics::Debug::AddVectoredExceptionHandler;
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // SAFETY: a handler that only reads the exception record and prints.
        if unsafe { AddVectoredExceptionHandler(1, Some(handler)) }.is_null() {
            log::warn!("crashwatch: could not add the handler");
        }
        // Which windows go on the way out (the fault is inside one's
        // procedure as it is destroyed).
        use windows::Win32::{System::Threading::GetCurrentThreadId, UI::WindowsAndMessaging::{SetWindowsHookExW, WH_CALLWNDPROC}};
        // SAFETY: a hook on this thread that only reads the message.
        if let Err(e) = unsafe { SetWindowsHookExW(WH_CALLWNDPROC, Some(destroying), None, GetCurrentThreadId()) } {
            log::warn!("crashwatch: no window hook: {e}");
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn destroying(code: i32, wp: windows::Win32::Foundation::WPARAM, lp: windows::Win32::Foundation::LPARAM) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::WindowsAndMessaging::{CallNextHookEx, GetClassNameW, GetWindowTextW, CWPSTRUCT, WM_DESTROY};
    if code >= 0 {
        if let Some(m) = (lp.0 as *const CWPSTRUCT).as_ref() {
            if m.message == WM_DESTROY {
                let mut c = [0u16; 128];
                let n = GetClassNameW(m.hwnd, &mut c).max(0) as usize;
                let mut t = [0u16; 128];
                let k = GetWindowTextW(m.hwnd, &mut t).max(0) as usize;
                use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetWindow, GetWindowRect, IsWindowVisible, GA_PARENT, GW_OWNER};
                let page = ns_engine::popup_page(m.hwnd.0 as usize);
                let parent = GetAncestor(m.hwnd, GA_PARENT).0 as usize;
                let owner = GetWindow(m.hwnd, GW_OWNER).map(|h| h.0 as usize).unwrap_or(0);
                let mut r = windows::Win32::Foundation::RECT::default();
                let _ = GetWindowRect(m.hwnd, &mut r);
                eprintln!(
                    "crashwatch: destroying {:#x} {:?} {:?} {page:?} parent {parent:#x} owner {owner:#x} visible {} rect {:?}",
                    m.hwnd.0 as usize,
                    String::from_utf16_lossy(&c[..n]),
                    String::from_utf16_lossy(&t[..k]),
                    IsWindowVisible(m.hwnd).as_bool(),
                    (r.left, r.top, r.right - r.left, r.bottom - r.top)
                );
            }
        }
    }
    CallNextHookEx(None, code, wp, lp)
}

#[cfg(not(windows))]
pub fn arm() {}

#[cfg(windows)]
unsafe extern "system" fn handler(info: *mut windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS) -> i32 {
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::HMODULE,
            System::LibraryLoader::{GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT},
        },
    };
    const CONTINUE_SEARCH: i32 = 0;
    let Some(rec) = info.as_ref().and_then(|i| i.ExceptionRecord.as_ref()) else { return CONTINUE_SEARCH };
    let code = rec.ExceptionCode.0 as u32;
    // Faults only: access violation, breakpoint (CHECK), stack overflow,
    // stack buffer overrun / fail-fast, heap corruption, illegal instruction.
    if !matches!(code, 0xC000_0005 | 0x8000_0003 | 0xC000_00FD | 0xC000_0409 | 0xC000_0374 | 0xC000_001D) {
        return CONTINUE_SEARCH;
    }
    let at = rec.ExceptionAddress as usize;
    let mut module = HMODULE::default();
    let mut name = [0u16; 260];
    let found = GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, PCWSTR(at as *const u16), &mut module).is_ok();
    let path = if found {
        let n = GetModuleFileNameW(Some(module), &mut name) as usize;
        String::from_utf16_lossy(&name[..n])
    } else {
        "?".into()
    };
    let offset = at.wrapping_sub(module.0 as usize);
    let thread = std::thread::current();
    eprintln!(
        "crashwatch: exception {code:#010x} at {at:#x} ({path}+{offset:#x}) on thread {:?} {:?}; info {:x?}",
        thread.id(),
        thread.name(),
        &rec.ExceptionInformation[..(rec.NumberParameters as usize).min(3)]
    );
    eprintln!("{}", std::backtrace::Backtrace::force_capture());
    CONTINUE_SEARCH
}
