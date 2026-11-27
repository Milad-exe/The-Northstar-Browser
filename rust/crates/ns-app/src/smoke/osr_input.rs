//! Smoke steps for off-screen pages' input beyond the mouse and keyboard
//! (ns-engine osr_drag.rs, osr_touch.rs, osr_ime.rs), run when pages render
//! off-screen (`NORTHSTAR_OSR=1`): text and a file dropped through the
//! input window's OLE drop target reach the page's `drop` handler; a drag
//! the page starts puts its text in the system drag's data object; touch
//! and pen reach the page as touch and pen pointers (not as the mouse); and
//! an IME's reconversion request gets the page's selection. Nothing moves
//! the user's mouse or reaches another program: the drop target is called
//! with a shell data object, a drag-out only builds its data object, and
//! pointer messages are sent to the input window.

use std::cell::Cell;

use serde_json::Value;
use windows::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    UI::WindowsAndMessaging::{PostMessageW, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE},
};

use super::{page_ready, probe_tab, probe_until, probe_value, schedule, serve_page, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};
use ns_engine::osr_input::{self, DropPhase, TouchPhase};

pub const FIRST: usize = 870;
pub const LAST: usize = 899;

const TITLE: &str = "Smoke OSR input";
/// A drop zone, a draggable box, a touch pad and a field at known places;
/// what reaches them is logged.
const PAGE: &str = r#"<!doctype html><title>Smoke OSR input</title><style>html,body{margin:0;height:100%;background:#fff}div{position:absolute;width:200px}#drop{left:20px;top:20px;height:100px;background:#eef}#drag{left:20px;top:150px;height:40px;background:#fee}#pad{left:260px;top:20px;height:200px;background:#efe;touch-action:none}#f{position:absolute;left:20px;top:230px;width:200px}</style>
<div id="drop">drop</div><div id="drag" draggable="true">drag me</div><div id="pad"></div><input id="f" value="henkan">
<script>window.log = { drops: [], pointers: [] };
const drop = document.getElementById('drop');
for (const t of ['dragenter', 'dragover']) drop.addEventListener(t, (e) => e.preventDefault());
drop.addEventListener('drop', (e) => { e.preventDefault(); log.drops.push({ text: e.dataTransfer.getData('text/plain'), files: [...e.dataTransfer.files].map((f) => f.name) }); });
document.getElementById('drag').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'northstar drag text'));
for (const t of ['pointerdown', 'pointermove', 'pointerup']) document.getElementById('pad').addEventListener(t, (e) => log.pointers.push([t, e.pointerType, Math.round(e.offsetX), Math.round(e.offsetY), Math.round(e.pressure * 100) / 100]));
</script>"#;
const FILE: &str = "northstar-smoke-drop.txt";

thread_local! {
    static TAB: Cell<u32> = const { Cell::new(0) };
    /// What the drop target answered over the page, then on the drop.
    static EFFECTS: Cell<(u32, u32)> = const { Cell::new((0, 0)) };
}

fn view_of(app: &App, w: u32, i: u32) -> Option<ns_engine::ViewId> {
    app.windows.get(&w)?.tabs.get(&i)?.view.as_ref().map(|v| v.id())
}

fn drop_file() -> std::path::PathBuf {
    std::env::temp_dir().join(FILE)
}

/// Post a mouse message at (`x`, `y`) of the page (layout pixels) to its input window.
fn mouse(app: &App, w: u32, i: u32, msg: u32, keys: usize, x: f64, y: f64) -> bool {
    let (Some(view), Some(win)) = (view_of(app, w, i), app.windows.get(&w)) else { return false };
    let Some(h) = ns_engine::osr_page_window(view) else { return false };
    let s = win.scale();
    let lp = LPARAM((((y * s) as isize) << 16) | ((x * s) as isize & 0xffff));
    // SAFETY: a message to the engine's own window on this thread's queue.
    unsafe { PostMessageW(Some(HWND(h as _)), msg, WPARAM(keys), lp).is_ok() }
}

fn log(smoke: &Smoke) -> Value {
    probe_value(smoke, "osr-input-log").cloned().unwrap_or(Value::Null)
}

fn probe_log(app: &App, smoke: &mut Smoke, next: usize, w: u32, i: u32, ok: impl Fn(&Value) -> bool + 'static) {
    probe_until(app, smoke, next, 5000, "osr-input-log", move |app| probe_tab(app, w, i, "osr-input-log", "window.log"), ok);
}

/// The logged pointers of type `kind` that went `event`.
fn pointers<'a>(v: &'a Value, event: &'a str, kind: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
    v["pointers"].as_array().into_iter().flatten().filter(move |p| p[0] == event && p[1] == kind)
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::real_input::FIRST;
    let i = TAB.with(Cell::get);
    let view = view_of(app, w, i);
    match n {
        870 => {
            if !ns_engine::osr_enabled() {
                schedule(app, next, 100);
                return None;
            }
            let Some(i) = app.create_tab(w, &serve_page(PAGE), TabOpts { active: true, ..Default::default() }) else {
                smoke.check("the off-screen input page opens", false, "no tab");
                schedule(app, next, 100);
                return None;
            };
            TAB.with(|t| t.set(i));
            wait_for(app, smoke, 871, 15000, move |app, _| page_ready(app, w, i, TITLE));
        }
        871 => {
            smoke.check("the off-screen input page loads", page_ready(app, w, i, TITLE), "not loaded");
            if let Err(e) = std::fs::write(drop_file(), "dropped") {
                log::warn!("smoke: the drop's file: {e}");
            }
            // Text and a file dragged over the drop zone, as Explorer offers them.
            let over = view.ok_or("no view".to_string()).and_then(|v| osr_input::offer_drop(v, 120.0, 70.0, "dropped text", &[drop_file()], DropPhase::Enter));
            smoke.check("an OLE drag enters an off-screen page's input window", over.is_ok(), format!("{over:?}"));
            schedule(app, 872, 800);
        }
        872 => {
            // Over again: by now the page has said it takes the drop.
            let over = view.ok_or("no view".to_string()).and_then(|v| osr_input::offer_drop(v, 120.0, 72.0, "", &[], DropPhase::Over));
            let dropped = view.ok_or("no view".to_string()).and_then(|v| osr_input::offer_drop(v, 120.0, 72.0, "dropped text", &[drop_file()], DropPhase::Drop));
            EFFECTS.with(|e| e.set((over.clone().unwrap_or(0), dropped.clone().unwrap_or(0))));
            smoke.check("the drop target takes the drop", dropped.is_ok(), format!("{dropped:?}"));
            probe_log(app, smoke, 873, w, i, |v| v["drops"].as_array().is_some_and(|d| !d.is_empty()));
        }
        873 => {
            let v = log(smoke);
            let d = &v["drops"][0];
            smoke.check(
                "text and a file dropped from another program reach the off-screen page's drop handler",
                d["text"] == "dropped text" && d["files"].as_array().is_some_and(|f| f.iter().any(|x| x == FILE)),
                &v["drops"],
            );
            let (over, dropped) = EFFECTS.with(Cell::get);
            // DROPEFFECT_COPY: the page's answer (UpdateDragCursor) reached OLE.
            smoke.check("the page's drop effect is reported back to OLE (copy)", over & 1 != 0 && dropped & 1 != 0, format!("over {over}, drop {dropped}"));
            let _ = std::fs::remove_file(drop_file());
            // A drag out of the page: press on the draggable box and move
            // with the button held (in the messages' key state).
            osr_input::set_drag_probe(true);
            let mut sent = mouse(app, w, i, WM_LBUTTONDOWN, 1, 60.0, 170.0);
            for k in 1..=6 {
                sent &= mouse(app, w, i, WM_MOUSEMOVE, 1, 60.0 + 8.0 * k as f64, 170.0 + 6.0 * k as f64);
            }
            smoke.check("a press and moves are posted to the page's input window", sent, "no input window");
            wait_for(app, smoke, 874, 5000, |_, _| osr_input::last_drag_out().is_some());
        }
        874 => {
            let out = osr_input::last_drag_out();
            smoke.check("a drag the off-screen page starts carries its text in the system drag's data object", out.as_deref() == Some("northstar drag text"), format!("{out:?}"));
            osr_input::set_drag_probe(false);
            mouse(app, w, i, WM_LBUTTONUP, 0, 108.0, 206.0);
            // A finger tapping and sliding on the pad, then a pen pressing
            // at half pressure.
            let sent = view.is_some_and(|v| {
                osr_input::send_touch(v, 0xF001, false, 300.0, 60.0, TouchPhase::Down, 0.0)
                    && osr_input::send_touch(v, 0xF001, false, 320.0, 90.0, TouchPhase::Move, 0.0)
                    && osr_input::send_touch(v, 0xF001, false, 320.0, 90.0, TouchPhase::Up, 0.0)
                    && osr_input::send_touch(v, 0xF002, true, 350.0, 150.0, TouchPhase::Down, 0.5)
                    && osr_input::send_touch(v, 0xF002, true, 350.0, 150.0, TouchPhase::Up, 0.0)
            });
            smoke.check("pointer messages are handed to the page's input window", sent, "no input window");
            probe_log(app, smoke, 875, w, i, |v| pointers(v, "pointerup", "pen").next().is_some());
        }
        875 => {
            let v = log(smoke);
            let down = pointers(&v, "pointerdown", "touch").next().cloned().unwrap_or_default();
            let moved = pointers(&v, "pointermove", "touch").next().is_some();
            let up = pointers(&v, "pointerup", "touch").next().is_some();
            // The pad is at (260, 20): the touch went down at (40, 40) in it.
            let at = (down[2].as_i64().unwrap_or(-99) - 40).abs() <= 2 && (down[3].as_i64().unwrap_or(-99) - 40).abs() <= 2;
            smoke.check("touch reaches the off-screen page as touch pointers (down, move, up) where it touched", at && moved && up, &v["pointers"]);
            let pen = pointers(&v, "pointerdown", "pen").next().cloned().unwrap_or_default();
            smoke.check("a pen reaches it as a pen, with its pressure", (pen[4].as_f64().unwrap_or(0.0) - 0.5).abs() < 0.02, &pen);
            let mouse_seen = ["pointerdown", "pointermove", "pointerup"].iter().any(|e| pointers(&v, e, "mouse").next().is_some());
            smoke.check("touch and pen are not also sent as the mouse", !mouse_seen, &v["pointers"]);
            // A word selected in the field, for the IME to reconvert: a
            // double-click on it (Chromium reports a selection the user
            // makes, not a script's).
            for _ in 0..2 {
                mouse(app, w, i, WM_LBUTTONDOWN, 1, 32.0, 240.0);
                mouse(app, w, i, WM_LBUTTONUP, 0, 32.0, 240.0);
            }
            wait_for(app, smoke, 876, 5000, move |_, _| view.and_then(osr_input::reconversion).is_some_and(|r| r.0 == "henkan"));
        }
        876 => {
            let r = view.and_then(osr_input::reconversion);
            smoke.check("an IME's reconversion request gets the off-screen page's selected text", r.as_ref().is_some_and(|r| r.0 == "henkan" && r.1 == "henkan"), format!("{r:?}"));
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(i);
            }
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
