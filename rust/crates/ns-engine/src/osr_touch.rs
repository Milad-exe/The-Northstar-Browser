//! Touch and pen on off-screen pages: the input window's pointer messages
//! (`WM_POINTER*`) become CEF touch events, with the contact's size, angle
//! and pressure, a pen's as a pen (or an eraser). Chromium makes taps,
//! scrolling, flings and pinch zoom of them itself (its gesture detector).
//! Handling them keeps Windows from also making mouse messages of them, so
//! a tap is not seen twice. A hovering pen is left to Windows (it moves the
//! mouse), as is the mouse itself. CEF's touch event has no pen tilt.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
};

use cef::*;
// Some of these serve only the smoke run's hooks (the `dev` feature).
#[cfg_attr(not(feature = "dev"), allow(unused_imports))]
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    Graphics::Gdi::{ClientToScreen, ScreenToClient},
    UI::{
        Input::{
            KeyboardAndMouse::{GetFocus, SetFocus},
            Pointer::{GetPointerPenInfo, GetPointerTouchInfo, GetPointerType, POINTER_FLAG_INCONTACT, POINTER_PEN_INFO, POINTER_TOUCH_INFO},
        },
        WindowsAndMessaging::{
            PEN_FLAG_ERASER, PEN_FLAG_INVERTED, PEN_MASK_PRESSURE, PEN_MASK_ROTATION, POINTER_INPUT_TYPE, PT_PEN, PT_TOUCH, TOUCH_MASK_CONTACTAREA, TOUCH_MASK_ORIENTATION,
            TOUCH_MASK_PRESSURE, WM_POINTERCAPTURECHANGED, WM_POINTERDOWN, WM_POINTERUP, WM_POINTERUPDATE,
        },
    },
};

/// One pointer as the system reports it (screen pixels).
#[derive(Clone, Copy, Debug)]
struct Contact {
    kind: PointerType,
    x: i32,
    y: i32,
    /// Half the contact's width and height (pixels), 0 when unknown.
    radius: (f32, f32),
    rotation: f32,
    /// 0–1, 0 when unknown.
    pressure: f32,
    in_contact: bool,
}

thread_local! {
    /// Pointers tests send, which the system does not know: each
    /// message's contact, in order.
    static FAKED: RefCell<HashMap<u32, VecDeque<Contact>>> = RefCell::new(HashMap::new());
}

/// Pressure from the system's 0–1024 scale.
fn pressure(v: u32) -> f32 {
    (v.min(1024) as f32) / 1024.0
}

fn read(id: u32) -> Option<Contact> {
    let mut t = POINTER_INPUT_TYPE::default();
    // SAFETY: out-parameters for the pointer of the message being handled.
    unsafe {
        if GetPointerType(id, &mut t).is_err() {
            return FAKED.with(|p| {
                let mut p = p.borrow_mut();
                let c = p.get_mut(&id)?.pop_front();
                p.retain(|_, q| !q.is_empty());
                c
            });
        }
        if t == PT_TOUCH {
            let mut i = POINTER_TOUCH_INFO::default();
            GetPointerTouchInfo(id, &mut i).ok()?;
            let r = i.rcContact;
            let area = i.touchMask & TOUCH_MASK_CONTACTAREA != 0;
            return Some(Contact {
                kind: PointerType::TOUCH,
                x: i.pointerInfo.ptPixelLocation.x,
                y: i.pointerInfo.ptPixelLocation.y,
                radius: if area { ((r.right - r.left) as f32 / 2.0, (r.bottom - r.top) as f32 / 2.0) } else { (0.0, 0.0) },
                rotation: if i.touchMask & TOUCH_MASK_ORIENTATION != 0 { i.orientation as f32 } else { 0.0 },
                pressure: if i.touchMask & TOUCH_MASK_PRESSURE != 0 { pressure(i.pressure) } else { 0.0 },
                in_contact: i.pointerInfo.pointerFlags.0 & POINTER_FLAG_INCONTACT.0 != 0,
            });
        }
        if t == PT_PEN {
            let mut i = POINTER_PEN_INFO::default();
            GetPointerPenInfo(id, &mut i).ok()?;
            let eraser = i.penFlags & (PEN_FLAG_ERASER | PEN_FLAG_INVERTED) != 0;
            return Some(Contact {
                kind: if eraser { PointerType::ERASER } else { PointerType::PEN },
                x: i.pointerInfo.ptPixelLocation.x,
                y: i.pointerInfo.ptPixelLocation.y,
                radius: (0.0, 0.0),
                rotation: if i.penMask & PEN_MASK_ROTATION != 0 { i.rotation as f32 } else { 0.0 },
                pressure: if i.penMask & PEN_MASK_PRESSURE != 0 { pressure(i.pressure) } else { 0.0 },
                in_contact: i.pointerInfo.pointerFlags.0 & POINTER_FLAG_INCONTACT.0 != 0,
            });
        }
        // The mouse and touchpads: left to the mouse messages.
        None
    }
}

/// A pointer message to the page's input window: sent to the page as a
/// touch event (`Some`), or left to Windows (`None`: the mouse, a pen
/// hovering, a pointer it does not know).
pub(crate) fn message(h: HWND, host: &BrowserHost, scale: f64, msg: u32, wparam: WPARAM) -> Option<LRESULT> {
    let id = (wparam.0 & 0xffff) as u32;
    let c = read(id)?;
    let type_ = match msg {
        WM_POINTERDOWN => TouchEventType::PRESSED,
        WM_POINTERUPDATE if c.in_contact => TouchEventType::MOVED,
        WM_POINTERUP => TouchEventType::RELEASED,
        WM_POINTERCAPTURECHANGED => TouchEventType::CANCELLED,
        _ => return None,
    };
    if type_ == TouchEventType::PRESSED {
        // As a press of the mouse: the page takes the keyboard.
        // SAFETY: this module's caller's own window.
        unsafe {
            if GetFocus() != h {
                let _ = SetFocus(Some(h));
            }
        }
    }
    let mut p = POINT { x: c.x, y: c.y };
    // SAFETY: a window handle and a point.
    let _ = unsafe { ScreenToClient(h, &mut p) };
    let s = scale as f32;
    let e = TouchEvent {
        id: id as i32,
        x: p.x as f32 / s,
        y: p.y as f32 / s,
        radius_x: c.radius.0 / s,
        radius_y: c.radius.1 / s,
        rotation_angle: c.rotation,
        pressure: c.pressure,
        type_,
        modifiers: crate::osr::key_flags_now(),
        pointer_type: c.kind,
    };
    host.send_touch_event(Some(&e));
    Some(LRESULT(0))
}

/// A touch phase a test posts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg(feature = "dev")]
pub enum TouchPhase {
    Down,
    Move,
    Up,
}

/// Hand pointer `pointer` (a touch, or a pen pressing with `pressure`) at
/// (`x`, `y`) of view `id`'s page (DIPs) to its input window's procedure, as
/// the system would; the window reads it back from here (tests).
#[cfg(feature = "dev")]
pub fn send_touch(id: crate::ViewId, pointer: u32, pen: bool, x: f64, y: f64, phase: TouchPhase, pressure: f32) -> bool {
    let Some(key) = crate::osr::page_window(id) else { return false };
    let h = HWND(key as _);
    let Some((_, scale)) = crate::osr::page_of(h) else { return false };
    let mut p = POINT { x: (x * scale).round() as i32, y: (y * scale).round() as i32 };
    // SAFETY: a window handle and a point.
    let _ = unsafe { ClientToScreen(h, &mut p) };
    let c = Contact {
        kind: if pen { PointerType::PEN } else { PointerType::TOUCH },
        x: p.x,
        y: p.y,
        radius: if pen { (0.0, 0.0) } else { (8.0, 8.0) },
        rotation: 0.0,
        pressure,
        in_contact: phase != TouchPhase::Up,
    };
    FAKED.with(|m| m.borrow_mut().entry(pointer).or_default().push_back(c));
    let msg = match phase {
        TouchPhase::Down => WM_POINTERDOWN,
        TouchPhase::Move => WM_POINTERUPDATE,
        TouchPhase::Up => WM_POINTERUP,
    };
    let lp = LPARAM((((p.y & 0xffff) as isize) << 16) | (p.x & 0xffff) as isize);
    // SAFETY: the window's own procedure, on its thread (the system takes
    // pointer messages neither posted nor sent).
    unsafe { crate::osr::wndproc(h, msg, WPARAM(pointer as usize & 0xffff), lp) };
    true
}

#[cfg(test)]
mod tests {
    #[test]
    fn pressure_is_normalised() {
        assert_eq!(super::pressure(512), 0.5);
        assert_eq!(super::pressure(4096), 1.0);
    }
}
