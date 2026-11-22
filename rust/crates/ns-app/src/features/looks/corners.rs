//! The page card's rounded corners (Electron: `view.setBorderRadius`). The
//! engine rounds a card with corner caps painted in the colour behind it
//! (ns_engine::set_page_corners); this keeps them on the cards and in the
//! colour the chrome actually paints at each corner.
//!
//! That colour is read from the chrome itself: a 2×2 capture of the chrome
//! page at each card corner (just outside the rounded card, where the shell
//! shows), so the theme's ground, its top light, a user theme's wash and the
//! card's own shadow all count. A cap is one flat colour, so a gradient that
//! changes within the 10px corner, the grain, and the card's hairline along
//! the arc are not reproduced — at that size the difference is a shade.

use std::{cell::RefCell, collections::HashMap};

use serde_json::json;

use crate::{app::App, window::Bounds};

/// Sample the chrome again after this long (ms): a layout change settles
/// first; a theme is re-read once its CSS has painted and again after any
/// transition.
const AFTER_LAYOUT: i64 = 150;
const AFTER_THEME: [i64; 2] = [300, 1000];

/// Ask (through the engine's wake) to re-read window `.0`'s corner colours;
/// `.1` is the request's generation, so only the newest one runs.
pub struct Sample(pub u32, pub u64);

#[derive(Default)]
struct Win {
    engine: Option<ns_engine::WinId>,
    cards: Vec<Bounds>,
    radius: f64,
    /// Colour behind each card's corners, as last read (same order as `cards`).
    behind: Vec<[u32; 4]>,
    /// The theme's shell colour: what a corner shows until it is read.
    shell: u32,
    /// Bumped by each sample request (only the newest runs) …
    generation: u64,
    /// … and by each theme change (a reply read under an older theme is dropped).
    theme: u64,
}

thread_local! {
    static WINS: RefCell<HashMap<u32, Win>> = RefCell::new(HashMap::new());
}

fn push(w: &Win) {
    let Some(engine) = w.engine else { return };
    let cards: Vec<ns_engine::CardCorners> = w
        .cards
        .iter()
        .enumerate()
        .map(|(i, b)| ns_engine::CardCorners { rect: b.rect(), behind: w.behind.get(i).copied().unwrap_or([w.shell; 4]) })
        .collect();
    ns_engine::set_page_corners(engine, &cards, w.radius);
}

fn schedule(id: u32, w: &mut Win, delays: &[i64]) {
    w.generation += 1;
    for d in delays {
        let generation = w.generation;
        ns_engine::post_delayed(*d, move || ns_engine::wake(Box::new(Sample(id, generation))));
    }
}

/// Window `id`'s page cards are now `cards` (empty: none shown), rounded by
/// `radius` (0 in the top-strip layout and HTML fullscreen, as in Electron).
pub fn place(id: u32, engine: ns_engine::WinId, cards: Vec<Bounds>, radius: f64) {
    WINS.with(|s| {
        let mut s = s.borrow_mut();
        let w = s.entry(id).or_insert_with(|| Win { shell: 0xff0a_0a0b, ..Default::default() });
        let cards = if radius > 0.0 { cards } else { Vec::new() };
        if w.engine == Some(engine) && w.cards == cards && w.radius == radius {
            return;
        }
        w.engine = Some(engine);
        if w.cards.len() != cards.len() {
            w.behind.clear();
        }
        w.cards = cards;
        w.radius = radius;
        push(w);
        if !w.cards.is_empty() {
            schedule(id, w, &[AFTER_LAYOUT]);
        }
    });
}

/// The chrome of window `id` was painted with a theme whose ground is
/// `shell` (`0xAARRGGBB`).
pub fn theme_changed(id: u32, shell: u32) {
    WINS.with(|s| {
        let mut s = s.borrow_mut();
        let w = s.entry(id).or_default();
        w.shell = shell;
        w.theme += 1;
        // The new ground at once; each corner's own colour follows.
        w.behind.clear();
        push(w);
        if !w.cards.is_empty() {
            schedule(id, w, &AFTER_THEME);
        }
    });
}

pub fn forget(id: u32) {
    WINS.with(|s| s.borrow_mut().remove(&id));
}

/// Where to read each corner's colour: the 2×2 chrome pixels in the card's
/// outermost corner (outside the arc, so the shell shows there).
fn spots(b: &Bounds) -> [(f64, f64); 4] {
    let (r, btm) = (b.x + b.w - 2.0, b.y + b.h - 2.0);
    [(b.x, b.y), (r, b.y), (b.x, btm), (r, btm)]
}

/// Read the colours behind window `s.0`'s card corners from its chrome.
pub fn sample(app: &App, s: &Sample) {
    let Some(win) = app.windows.get(&s.0) else {
        forget(s.0);
        return;
    };
    let Some((cards, theme)) = WINS.with(|w| w.borrow().get(&s.0).filter(|w| w.generation == s.1).map(|w| (w.cards.clone(), w.theme))) else { return };
    let id = s.0;
    for (i, card) in cards.into_iter().enumerate() {
        for (corner, (x, y)) in spots(&card).into_iter().enumerate() {
            let clip = json!({"x": x, "y": y, "width": 2, "height": 2, "scale": 1});
            win.chrome.cdp("Page.captureScreenshot", json!({"format": "png", "clip": clip}), move |r| {
                let colour = r.as_ref().and_then(|v| v["data"].as_str()).and_then(average);
                let Some(colour) = colour else {
                    log::warn!("corners: reading the chrome at a card corner failed");
                    return;
                };
                WINS.with(|s| {
                    let mut s = s.borrow_mut();
                    // Still the same card under the same theme.
                    let Some(w) = s.get_mut(&id).filter(|w| w.theme == theme && w.cards.get(i) == Some(&card)) else { return };
                    if w.behind.len() != w.cards.len() {
                        w.behind = vec![[w.shell; 4]; w.cards.len()];
                    }
                    if w.behind[i][corner] != colour {
                        w.behind[i][corner] = colour;
                        push(w);
                    }
                });
            });
        }
    }
}

/// The mean colour of a base64 PNG, as opaque `0xAARRGGBB`.
pub fn average(b64: &str) -> Option<u32> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let mut dec = png::Decoder::new(std::io::Cursor::new(bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let ch = info.color_type.samples();
    if ch < 3 {
        return None;
    }
    let px = &buf[..info.buffer_size()];
    let n = (px.len() / ch) as u32;
    if n == 0 {
        return None;
    }
    let mut sum = [0u32; 3];
    for p in px.chunks_exact(ch) {
        for c in 0..3 {
            sum[c] += p[c] as u32;
        }
    }
    Some(0xff00_0000 | (sum[0] / n) << 16 | (sum[1] / n) << 8 | (sum[2] / n))
}

/// The colours window `id`'s cards are rounded with now (for the smoke run).
pub fn current(id: u32) -> Vec<[u32; 4]> {
    WINS.with(|s| s.borrow().get(&id).map(|w| (0..w.cards.len()).map(|i| w.behind.get(i).copied().unwrap_or([w.shell; 4])).collect()).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corners_are_read_inside_the_card_box() {
        let b = Bounds { x: 256.0, y: 54.0, w: 1016.0, h: 738.0 };
        assert_eq!(spots(&b), [(256.0, 54.0), (1270.0, 54.0), (256.0, 790.0), (1270.0, 790.0)]);
    }

    #[test]
    fn a_png_averages() {
        let mut bytes = Vec::new();
        {
            let mut e = png::Encoder::new(&mut bytes, 2, 1);
            e.set_color(png::ColorType::Rgba);
            e.set_depth(png::BitDepth::Eight);
            e.write_header().unwrap().write_image_data(&[10, 20, 30, 255, 30, 40, 50, 255]).unwrap();
        }
        assert_eq!(average(&crate::surface::b64(&bytes)), Some(0xff14_1e28));
    }
}
