//! The ramp: a ground, an accent and a mode in, a whole token set out.

use serde::Serialize;

use crate::color::{byte_str, contrast, from_lch, hex_to_rgb, rgba, to_lch, Lch};
use crate::js::{clamp01, max, min, num_to_string, round_to, to_fixed};
use crate::seed::{Mode, Position, Seed};

/// L0 is clamped to a window per mode.
pub const L_WINDOW_DARK: [f64; 2] = [0.06, 0.42];
pub const L_WINDOW_LIGHT: [f64; 2] = [0.80, 0.99];
pub const VIVID_L_WINDOW_DARK: [f64; 2] = [0.04, 0.55];
pub const VIVID_L_WINDOW_LIGHT: [f64; 2] = [0.68, 0.99];

/// Lightness offsets from the ground for each layer.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Ramp {
    pub bg: f64,
    pub shell: f64,
    pub page: f64,
    pub surface: f64,
    pub surface2: f64,
}

pub const RAMP_DARK: Ramp = Ramp {
    bg: -0.030,
    shell: 0.0,
    page: 0.040,
    surface: 0.085,
    surface2: 0.125,
};
pub const RAMP_LIGHT: Ramp = Ramp {
    bg: -0.050,
    shell: 0.0,
    page: 0.045,
    surface: 0.032,
    surface2: 0.016,
};

/// The ramp offsets for a mode.
pub fn ramp(mode: Mode) -> Ramp {
    if mode.is_light() {
        RAMP_LIGHT
    } else {
        RAMP_DARK
    }
}

/// The L0 window for a mode.
pub fn l_window(mode: Mode) -> [f64; 2] {
    if mode.is_light() {
        L_WINDOW_LIGHT
    } else {
        L_WINDOW_DARK
    }
}

#[derive(Clone, Copy)]
enum Layer {
    Bg,
    Shell,
    Page,
    Surface,
    Surface2,
}

/// (hue drift in degrees, chroma multiplier) per layer, scaled by depth.
fn depth_of(mode: Mode, layer: Layer) -> (f64, f64) {
    match (mode, layer) {
        (_, Layer::Bg) => (-4.0, 0.60),
        (_, Layer::Shell) => (0.0, 1.00),
        (_, Layer::Page) => (2.0, 1.15),
        (Mode::Dark, Layer::Surface) => (4.0, 1.40),
        (Mode::Dark, Layer::Surface2) => (6.0, 1.70),
        (Mode::Light, Layer::Surface) => (4.0, 1.35),
        (Mode::Light, Layer::Surface2) => (6.0, 1.50),
    }
}

fn ramp_offset(r: &Ramp, layer: Layer) -> f64 {
    match layer {
        Layer::Bg => r.bg,
        Layer::Shell => r.shell,
        Layer::Page => r.page,
        Layer::Surface => r.surface,
        Layer::Surface2 => r.surface2,
    }
}

pub const DEPTH_DEFAULT: f64 = 0.55;
pub const GROUND_CHROMA_MAX: f64 = 0.060;
pub const VIVID_CHROMA_MAX: f64 = 0.190;
pub const TEXT_CHROMA_MAX: f64 = 0.014;
pub const INK_CHROMA_MAX: f64 = 0.075;
/// The constant lightness every wheel dot sits at.
pub const WHEEL_L: f64 = 0.72;
/// The band a wheel seed's `level` spans, per mode.
pub const GROUND_L_DARK: [f64; 2] = [0.06, 0.30];
pub const GROUND_L_LIGHT: [f64; 2] = [0.88, 0.98];
/// Where a level-less seed already sits on the band.
pub const DEFAULT_LEVEL: f64 = 0.485;
/// The house accent per mode.
pub const HOUSE_ACCENT_DARK: &str = "#7fb0ff";
pub const HOUSE_ACCENT_LIGHT: &str = "#1a62d6";
/// Pool alpha of the gradient wash per mode.
pub const GRAD_ALPHA_DARK: f64 = 0.50;
pub const GRAD_ALPHA_LIGHT: f64 = 0.40;

/// The default pool positions for one, two and three colours.
pub const DEFAULT_POS: [&[Position]; 3] = [
    &[Position::new(0.30, 0.28)],
    &[Position::new(0.24, 0.22), Position::new(0.80, 0.82)],
    &[
        Position::new(0.22, 0.20),
        Position::new(0.82, 0.34),
        Position::new(0.48, 0.86),
    ],
];

pub fn house_accent(mode: Mode) -> &'static str {
    if mode.is_light() {
        HOUSE_ACCENT_LIGHT
    } else {
        HOUSE_ACCENT_DARK
    }
}

pub fn ground_band(mode: Mode) -> [f64; 2] {
    if mode.is_light() {
        GROUND_L_LIGHT
    } else {
        GROUND_L_DARK
    }
}

/// Where a ground of lightness `l` sits on the mode's band, as 0..1.
pub fn ground_level_for(mode: Mode, l: f64) -> f64 {
    let [lo, hi] = ground_band(mode);
    clamp01((l - lo) / (hi - lo))
}

/// One position per colour: the seed's own where it is a finite pair
/// (clamped into 0..1), else the default spread for that many colours.
pub fn positions_for<S: AsRef<str>>(
    colors: &[S],
    positions: Option<&[Option<Position>]>,
) -> Vec<Position> {
    let n = colors.len().clamp(1, 3);
    let fallback = DEFAULT_POS[n - 1];
    (0..colors.len())
        .map(
            |i| match positions.and_then(|p| p.get(i)).and_then(|p| *p) {
                Some(p) if p.x.is_finite() && p.y.is_finite() => {
                    Position::new(clamp01(p.x), clamp01(p.y))
                }
                _ => *fallback.get(i).unwrap_or(&fallback[fallback.len() - 1]),
            },
        )
        .collect()
}

/// The CSS for a theme's gradient wash — stacked radial pools, one per
/// valid colour, each at its position. `"none"` when nothing parses.
/// `intensity` defaults to 0.7.
pub fn gradient_css<S: AsRef<str>>(
    colors: &[S],
    positions: Option<&[Option<Position>]>,
    mode: Mode,
    intensity: Option<f64>,
) -> String {
    let cols: Vec<Lch> = colors.iter().filter_map(|c| to_lch(c.as_ref())).collect();
    if cols.is_empty() {
        return "none".into();
    }
    let inten = clamp01(intensity.unwrap_or(0.7));
    let pos = positions_for(colors, positions);
    let a = num_to_string(if mode.is_light() {
        GRAD_ALPHA_LIGHT
    } else {
        GRAD_ALPHA_DARK
    });
    cols.iter()
        .enumerate()
        .map(|(i, c)| {
            let p = pos.get(i).copied().unwrap_or(Position::new(0.5, 0.5));
            let hex = from_lch(Lch::new(c.l, c.c * (0.55 + inten * 0.75), c.h));
            let x = to_fixed(p.x * 100.0, 1);
            let y = to_fixed(p.y * 100.0, 1);
            format!(
                "radial-gradient(ellipse 85% 85% at {x}% {y}%, {} 0%, {} 62%)",
                rgba(&hex, &a),
                rgba(&hex, "0")
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// The roles a wheel seed resolves to.
#[derive(Debug, Clone, PartialEq)]
pub struct WheelRoles {
    pub base: String,
    pub accent: String,
    pub picked: Vec<Lch>,
    pub intensity: f64,
}

/// Turn a wheel seed's dots into the `{ base, accent }` the ramp
/// understands. `None` when no dot parses (or the seed has no `colors`).
pub fn roles_from_colors(seed: &Seed) -> Option<WheelRoles> {
    let picked: Vec<Lch> = seed
        .colors
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter_map(|c| to_lch(c))
        .collect();
    if picked.is_empty() {
        return None;
    }
    let intensity = clamp01(seed.intensity.unwrap_or(0.7));
    let primary = picked[0];
    let dark = !seed.mode.is_light();
    let band = ground_band(seed.mode);
    let level = seed.level.filter(|l| l.is_finite());
    let base = from_lch(Lch::new(
        match level {
            Some(l) => band[0] + (band[1] - band[0]) * clamp01(l),
            None => {
                if dark {
                    0.09 + primary.l * 0.12
                } else {
                    0.86 + primary.l * 0.10
                }
            }
        },
        primary.c * intensity,
        primary.h,
    ));
    let rest = if picked.len() > 1 {
        &picked[1..]
    } else {
        &picked[..]
    };
    let pick = rest
        .iter()
        .skip(1)
        .fold(rest[0], |a, b| if b.c > a.c { *b } else { a });
    let accent_band = if dark { [0.58, 0.80] } else { [0.42, 0.60] };
    let accent = if pick.c < 0.02 {
        house_accent(seed.mode).to_string()
    } else {
        from_lch(Lch::new(
            min(accent_band[1], max(accent_band[0], pick.l)),
            max(0.12, pick.c),
            pick.h,
        ))
    };
    Some(WheelRoles {
        base,
        accent,
        picked,
        intensity,
    })
}

/// The two colours the app icon is painted from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Icon {
    pub field: String,
    pub mark: String,
}

/// A derived theme: the mode, the tokens in the order they are written, and
/// the icon colours.
#[derive(Debug, Clone, PartialEq)]
pub struct Derived {
    pub mode: Mode,
    pub tokens: Vec<(String, String)>,
    pub icon: Icon,
}

impl Derived {
    /// Look a token up by its custom-property name (`"--shell"`).
    pub fn get(&self, name: &str) -> Option<&str> {
        token(&self.tokens, name)
    }
}

/// Look a token up by name in a token list.
pub fn token<'a>(tokens: &'a [(String, String)], name: &str) -> Option<&'a str> {
    tokens
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

/// Derive the complete token set for a seed.
pub fn derive(seed: &Seed) -> Derived {
    let mode = seed.mode;
    let dark = !mode.is_light();
    let wheel = if seed.is_wheel() {
        roles_from_colors(seed)
    } else {
        None
    };
    let ground = to_lch(match &wheel {
        Some(w) => w.base.as_str(),
        None => seed.base.as_deref().unwrap_or(""),
    })
    .unwrap_or(Lch::new(0.2, 0.0, 0.0));
    let accent_lch = to_lch(match &wheel {
        Some(w) => w.accent.as_str(),
        None => seed.accent.as_deref().unwrap_or(""),
    })
    .or_else(|| to_lch(house_accent(mode)))
    .expect("house accent parses");
    let vivid = seed.vivid;
    let [lo, hi] = match (vivid, mode) {
        (true, Mode::Dark) => VIVID_L_WINDOW_DARK,
        (true, Mode::Light) => VIVID_L_WINDOW_LIGHT,
        (false, m) => l_window(m),
    };
    let l0 = min(hi, max(lo, ground.l));
    let r = ramp(mode);
    let (tl_text, tl_text2) = if dark { (0.97, 0.72) } else { (0.22, 0.46) };
    let headroom = if dark {
        min(1.0, max(0.42, 1.0 - max(0.0, l0 - 0.12) * 1.5))
    } else {
        1.0
    };
    let step = |layer: Layer| min(1.0, max(0.0, l0 + ramp_offset(&r, layer) * headroom));

    let ground_c = min(
        ground.c,
        if vivid {
            VIVID_CHROMA_MAX
        } else {
            GROUND_CHROMA_MAX
        },
    );
    let ink_lch = seed.ink.as_deref().and_then(to_lch);
    let text_h = ink_lch.map_or(ground.h, |i| i.h);
    let text_c = match ink_lch {
        Some(i) => min(i.c, INK_CHROMA_MAX),
        None => min(ground.c, TEXT_CHROMA_MAX),
    };
    let depth = clamp01(seed.depth.unwrap_or(DEPTH_DEFAULT));
    let g_key = |layer: Layer| {
        let (dh, c_mul) = depth_of(mode, layer);
        let c = max(0.0, ground_c * (1.0 + (c_mul - 1.0) * depth));
        from_lch(Lch::new(step(layer), c, ground.h + dh * depth))
    };
    let t = |l: f64| from_lch(Lch::new(l, text_c, text_h));

    let meets =
        |l: f64, floor: f64, grounds: &[String], apart: Option<(f64, f64)>| -> Option<String> {
            if let Some((al, amin)) = apart {
                if (l - al).abs() < amin {
                    return None;
                }
            }
            let hex = t(l);
            if grounds.iter().all(|bg| contrast(&hex, bg) >= floor) {
                Some(hex)
            } else {
                None
            }
        };
    let solve =
        |start_l: f64, floor: f64, grounds: &[String], apart: Option<(f64, f64)>| -> String {
            if let Some(hit) = meets(start_l, floor, grounds, apart) {
                return hit;
            }
            let mut d = 0.02;
            while d <= 1.0 {
                let up = if start_l + d <= 1.0 {
                    meets(start_l + d, floor, grounds, apart)
                } else {
                    None
                };
                let down = if start_l - d >= 0.0 {
                    meets(start_l - d, floor, grounds, apart)
                } else {
                    None
                };
                match (up, down) {
                    (Some(u), Some(dn)) => return if dark { u } else { dn },
                    (Some(u), None) => return u,
                    (None, Some(dn)) => return dn,
                    (None, None) => {}
                }
                d += 0.02;
            }
            t(if dark { 1.0 } else { 0.0 })
        };

    let ink_rgb = hex_to_rgb(&t(if dark { 0.98 } else { 0.12 })).unwrap_or([0.0; 3]);
    let ink = |alpha: &str| {
        format!(
            "rgba({},{},{},{})",
            byte_str(ink_rgb[0]),
            byte_str(ink_rgb[1]),
            byte_str(ink_rgb[2]),
            alpha
        )
    };

    let accent = from_lch(accent_lch);
    let accent2 = from_lch(Lch::new(
        max(0.20, accent_lch.l - 0.10),
        accent_lch.c * 0.95,
        accent_lch.h,
    ));
    let accent_ink = if contrast(&accent, "#ffffff") >= contrast(&accent, "#12080a") {
        from_lch(Lch::new(0.98, 0.008, accent_lch.h))
    } else {
        from_lch(Lch::new(0.16, 0.03, accent_lch.h))
    };
    let a_rgb = hex_to_rgb(&accent).unwrap_or([0.0; 3]);

    let accent_is_red = (accent_lch.h > 5.0 && accent_lch.h < 55.0) && accent_lch.c > 0.09;
    let danger_hue = if accent_is_red { 22.0 } else { 27.0 };
    let danger_c = if accent_is_red { 0.17 } else { 0.19 };
    let mut danger = from_lch(Lch::new(
        if dark { 0.74 } else { 0.55 },
        danger_c,
        danger_hue,
    ));
    {
        let card = g_key(Layer::Surface);
        let step_l = if dark { 0.02 } else { -0.02 };
        let mut l = if dark { 0.74 } else { 0.55 };
        let mut i = 0;
        while i < 40 && contrast(&danger, &card) < 3.0 {
            l += step_l;
            if l > 1.0 || l < 0.0 {
                break;
            }
            danger = from_lch(Lch::new(l, danger_c, danger_hue));
            i += 1;
        }
    }

    let text_hex = solve(
        tl_text,
        4.5,
        &[g_key(Layer::Page), g_key(Layer::Surface)],
        None,
    );
    let text2_hex = solve(
        tl_text2,
        if vivid { 3.0 } else { 4.5 },
        &[g_key(Layer::Shell), g_key(Layer::Surface)],
        Some((to_lch(&text_hex).map_or(f64::NAN, |c| c.l), 0.10)),
    );
    let text3_hex = {
        let grounds = [g_key(Layer::Shell), g_key(Layer::Surface)];
        let toward = if dark { -0.02 } else { 0.02 };
        let start_l = to_lch(&text2_hex).map_or(f64::NAN, |c| c.l);
        let mut best = text2_hex.clone();
        let mut l = start_l + toward;
        while (0.0..=1.0).contains(&l) {
            let hex = t(l);
            if !grounds.iter().all(|bg| contrast(&hex, bg) >= 3.0) {
                break;
            }
            best = hex;
            l += toward;
        }
        best
    };

    let light = mode.is_light();
    let surface_hi = round_to(
        (if light { 0.9 } else { 0.08 }) + (if light { 0.0 } else { 0.10 }) * depth,
        3,
    );
    let surface_grad = if depth > 0.0 {
        format!(
            "linear-gradient(180deg, rgba(255,255,255,{}) 0%, rgba(255,255,255,0) 42%)",
            num_to_string(round_to((if light { 0.42 } else { 0.03 }) * depth, 3))
        )
    } else {
        "none".into()
    };

    let shell = g_key(Layer::Shell);
    let mut tokens: Vec<(String, String)> = vec![
        ("--shell".into(), shell.clone()),
        ("--page".into(), g_key(Layer::Page)),
        ("--bg".into(), g_key(Layer::Bg)),
        ("--surface".into(), g_key(Layer::Surface)),
        ("--surface-2".into(), g_key(Layer::Surface2)),
        ("--text".into(), text_hex.clone()),
        ("--text-2".into(), text2_hex),
        ("--text-3".into(), text3_hex),
        ("--border".into(), ink("0.1")),
        ("--border-2".into(), ink("0.18")),
        ("--hover".into(), ink("0.06")),
        ("--active-bg".into(), ink("0.11")),
        ("--accent".into(), accent),
        ("--accent-2".into(), accent2),
        (
            "--accent-wash".into(),
            format!(
                "rgba({},{},{},0.20)",
                byte_str(a_rgb[0]),
                byte_str(a_rgb[1]),
                byte_str(a_rgb[2])
            ),
        ),
        ("--accent-ink".into(), accent_ink),
        ("--danger".into(), danger),
        (
            "--shadow-pop".into(),
            if light {
                "0 10px 30px rgba(30,35,60,0.14), 0 2px 6px rgba(30,35,60,0.08)"
            } else {
                "0 16px 40px rgba(0,0,0,0.45), 0 2px 8px rgba(0,0,0,0.30)"
            }
            .into(),
        ),
        (
            "--surface-hi".into(),
            format!(
                "inset 0 0.5px 0 rgba(255,255,255,{})",
                num_to_string(surface_hi)
            ),
        ),
        ("--surface-grad".into(), surface_grad),
        (
            "--shadow-lift".into(),
            if light {
                "0 0.5px 1px rgba(30,35,60,0.12), 0 1px 3px rgba(30,35,60,0.08)"
            } else {
                "0 0.5px 1px rgba(0,0,0,0.45), 0 1px 3px rgba(0,0,0,0.22)"
            }
            .into(),
        ),
        (
            "--shadow-card".into(),
            if light {
                "0 1px 2px rgba(30,35,60,0.07), 0 8px 24px -10px rgba(30,35,60,0.18)"
            } else {
                "0 1px 2px rgba(0,0,0,0.35), 0 8px 24px -8px rgba(0,0,0,0.55)"
            }
            .into(),
        ),
        (
            "--shell-light".into(),
            if light {
                "linear-gradient(180deg, rgba(255,255,255,0.40), rgba(255,255,255,0) 220px)"
            } else {
                "linear-gradient(180deg, rgba(255,255,255,0.035), rgba(255,255,255,0) 220px)"
            }
            .into(),
        ),
        (
            "--light-pool".into(),
            if light {
                "rgba(255,255,255,0.70)"
            } else {
                "rgba(255,255,255,0.05)"
            }
            .into(),
        ),
    ];

    let wash = match &seed.colors {
        Some(c) if c.len() >= 2 => gradient_css(
            c,
            seed.positions.as_deref(),
            mode,
            Some(wheel.as_ref().map_or(1.0, |w| w.intensity)),
        ),
        _ => "none".into(),
    };
    tokens.push(("--shell-wash".into(), wash));
    tokens.push((
        "--grain".into(),
        num_to_string(seed.grain.map_or(0.0, clamp01)),
    ));

    let mark = text_hex;
    Derived {
        mode,
        tokens,
        icon: Icon { field: shell, mark },
    }
}

/// Serialise tokens into one CSS rule: `selector{k:v;k:v}`, with
/// `color-scheme:<mode>` appended when a mode is given. The original's
/// default selector is [`DEFAULT_SELECTOR`].
pub fn to_css(tokens: &[(String, String)], selector: &str, mode: Option<Mode>) -> String {
    let mut decls: Vec<String> = tokens.iter().map(|(k, v)| format!("{k}:{v}")).collect();
    if let Some(m) = mode {
        decls.push(format!("color-scheme:{}", m.as_str()));
    }
    format!("{selector}{{{}}}", decls.join(";"))
}

/// The selector `toCss` uses when none is given.
pub const DEFAULT_SELECTOR: &str = "html[data-theme=\"custom\"]";

/// The three contrasts every screen depends on, rounded to two places.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Contrast {
    pub body: f64,
    pub on_accent: f64,
    pub accent_on_page: f64,
}

/// The outcome of [`validate`]. `contrast` is `None` when the seed failed
/// before derivation (no usable colours).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Validation {
    pub ok: bool,
    pub errors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contrast: Option<Contrast>,
}

/// Is this seed a theme somebody can read?
pub fn validate(seed: &Seed) -> Validation {
    let mut errors = Vec::new();
    if let Some(colors) = &seed.colors {
        let good = colors.iter().filter(|c| hex_to_rgb(c).is_some()).count();
        if good == 0 {
            errors.push("pick at least one colour".to_string());
        }
        if good > 3 {
            errors.push("three colours is the most a gradient can hold".to_string());
        }
    } else {
        if hex_to_rgb(seed.base.as_deref().unwrap_or("")).is_none() {
            errors.push("base is not a hex colour".to_string());
        }
        if hex_to_rgb(seed.accent.as_deref().unwrap_or("")).is_none() {
            errors.push("accent is not a hex colour".to_string());
        }
    }
    if !errors.is_empty() {
        return Validation {
            ok: false,
            errors,
            contrast: None,
        };
    }
    let d = derive(seed);
    let tk = |k: &str| d.get(k).unwrap_or("").to_string();
    let body = contrast(&tk("--text"), &tk("--page"));
    let on_accent = contrast(&tk("--accent-ink"), &tk("--accent"));
    let accent_on_page = contrast(&tk("--accent"), &tk("--page"));
    let r2 = |x: f64| num_to_string(round_to(x, 2));
    if body < 4.5 {
        errors.push(format!(
            "body text on the page is {}:1, below 4.5:1",
            r2(body)
        ));
    }
    if on_accent < 3.0 {
        errors.push(format!(
            "text on the accent is {}:1, below 3:1",
            r2(on_accent)
        ));
    }
    if accent_on_page < 2.0 {
        errors.push(format!(
            "the accent is {}:1 against the page — too close to it to mark anything",
            r2(accent_on_page)
        ));
    }
    Validation {
        ok: errors.is_empty(),
        errors,
        contrast: Some(Contrast {
            body: round_to(body, 2),
            on_accent: round_to(on_accent, 2),
            accent_on_page: round_to(accent_on_page, 2),
        }),
    }
}
