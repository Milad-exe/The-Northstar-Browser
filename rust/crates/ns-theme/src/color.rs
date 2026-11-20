//! sRGB ⇄ OKLab ⇄ OKLCH, hex parsing, WCAG luminance and contrast.

use crate::js;
use crate::math;

/// An sRGB colour with channels in 0..1 (not clamped).
pub type Rgb = [f64; 3];

/// An OKLCH colour: `l` 0..1, `c` 0..~0.4, `h` in degrees.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Lch {
    pub l: f64,
    pub c: f64,
    pub h: f64,
}

impl Lch {
    pub const fn new(l: f64, c: f64, h: f64) -> Self {
        Lch { l, c, h }
    }
}

fn srgb_to_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        math::pow((c + 0.055) / 1.055, 2.4)
    }
}

fn linear_to_srgb(c: f64) -> f64 {
    if c <= 0.0031308 {
        c * 12.92
    } else {
        1.055 * math::pow(c, 1.0 / 2.4) - 0.055
    }
}

/// `#rgb` / `#rrggbb` (the `#` optional, surrounding whitespace ignored) →
/// channels in 0..1. `None` for anything else.
pub fn hex_to_rgb(hex: &str) -> Option<Rgb> {
    let t = js::trim(hex);
    let h = t.strip_prefix('#').unwrap_or(t);
    let expanded: String;
    let h = if h.encode_utf16().count() == 3 && h.is_ascii() {
        expanded = h.chars().flat_map(|c| [c, c]).collect();
        expanded.as_str()
    } else {
        h
    };
    if h.len() != 6 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let ch = |i: usize| {
        u8::from_str_radix(&h[i..i + 2], 16)
            .map(|v| v as f64 / 255.0)
            .ok()
    };
    Some([ch(0)?, ch(2)?, ch(4)?])
}

/// One channel, 0..1, as the byte JS would write (`Math.round(clamp01(v) * 255)`).
pub(crate) fn channel_byte(v: f64) -> f64 {
    js::math_round(js::clamp01(v) * 255.0)
}

fn byte_hex(v: f64) -> String {
    let b = channel_byte(v);
    if b.is_nan() {
        "NaN".into()
    } else {
        format!("{:02x}", b as u32)
    }
}

/// Channels (clamped into 0..1) → `#rrggbb`, lower case.
pub fn rgb_to_hex(rgb: Rgb) -> String {
    format!(
        "#{}{}{}",
        byte_hex(rgb[0]),
        byte_hex(rgb[1]),
        byte_hex(rgb[2])
    )
}

/// sRGB → OKLab `[L, a, b]`.
pub fn rgb_to_oklab(rgb: Rgb) -> [f64; 3] {
    let (r, g, b) = (
        srgb_to_linear(rgb[0]),
        srgb_to_linear(rgb[1]),
        srgb_to_linear(rgb[2]),
    );
    let l = math::cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    let m = math::cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    let s = math::cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    [
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ]
}

/// OKLab `[L, a, b]` → sRGB (unclamped; may fall outside 0..1).
pub fn oklab_to_rgb(lab: [f64; 3]) -> Rgb {
    let [ll, a, b] = lab;
    let l = math::pow(ll + 0.3963377774 * a + 0.2158037573 * b, 3.0);
    let m = math::pow(ll - 0.1055613458 * a - 0.0638541728 * b, 3.0);
    let s = math::pow(ll - 0.0894841775 * a - 1.2914855480 * b, 3.0);
    [
        linear_to_srgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
        linear_to_srgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
        linear_to_srgb(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s),
    ]
}

/// hex → OKLCH, `None` if the hex does not parse.
pub fn to_lch(hex: &str) -> Option<Lch> {
    let rgb = hex_to_rgb(hex)?;
    let [l, a, b] = rgb_to_oklab(rgb);
    Some(Lch {
        l,
        c: js::hypot(a, b),
        h: (math::atan2(b, a) * 180.0 / std::f64::consts::PI + 360.0) % 360.0,
    })
}

/// OKLCH → hex, gamut-mapped by pulling chroma in (×0.88, up to 24 times)
/// until it fits sRGB; falls back to the neutral at that lightness.
pub fn from_lch(lch: Lch) -> String {
    let rad = lch.h * std::f64::consts::PI / 180.0;
    let mut c = js::max(0.0, lch.c);
    let (cos, sin) = (math::cos(rad), math::sin(rad));
    for _ in 0..24 {
        let rgb = oklab_to_rgb([lch.l, cos * c, sin * c]);
        if rgb.iter().all(|v| *v >= -0.0005 && *v <= 1.0005) {
            return rgb_to_hex(rgb);
        }
        c *= 0.88;
    }
    rgb_to_hex(oklab_to_rgb([lch.l, 0.0, 0.0]))
}

/// WCAG relative luminance; 0 for an unparseable hex.
pub fn luminance(hex: &str) -> f64 {
    match hex_to_rgb(hex) {
        None => 0.0,
        Some(rgb) => {
            let [r, g, b] = rgb.map(srgb_to_linear);
            0.2126 * r + 0.7152 * g + 0.0722 * b
        }
    }
}

/// WCAG contrast ratio between two hex colours (1..21).
pub fn contrast(a: &str, b: &str) -> f64 {
    let (la, lb) = (luminance(a), luminance(b));
    (js::max(la, lb) + 0.05) / (js::min(la, lb) + 0.05)
}

/// hex → `rgba(r,g,b,alpha)`; an unparseable hex is black. `alpha` is
/// inserted as given, so pass it already formatted.
pub fn rgba(hex: &str, alpha: &str) -> String {
    let c = hex_to_rgb(hex).unwrap_or([0.0; 3]);
    format!(
        "rgba({},{},{},{})",
        byte_str(c[0]),
        byte_str(c[1]),
        byte_str(c[2]),
        alpha
    )
}

pub(crate) fn byte_str(v: f64) -> String {
    js::num_to_string(channel_byte(v))
}
