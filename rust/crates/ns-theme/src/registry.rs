//! The theme registry: the built-ins, user themes, and the one lookup the
//! rest of the app uses. Only the pure parts — reading `customThemes` from
//! settings is the caller's job; pass the list in.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::color::{from_lch, to_lch, Lch};
use crate::derive::{
    derive, ground_level_for, house_accent, to_css, token, validate, Contrast, Icon, DEFAULT_LEVEL,
    GROUND_CHROMA_MAX, HOUSE_ACCENT_DARK, HOUSE_ACCENT_LIGHT, WHEEL_L,
};
use crate::js;
use crate::seed::{Mode, Position, Seed};

/// The house accent, which built-ins share: `(dark, light)`.
pub const IDENTITY_ACCENT: (&str, &str) = (HOUSE_ACCENT_DARK, HOUSE_ACCENT_LIGHT);

/// Prefix of every user theme id.
pub const CUSTOM_PREFIX: &str = "custom:";

/// The wheel's own chroma limit.
pub const WHEEL_MAX_C: f64 = 0.16;

/// The five colours a picker miniature needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Swatch {
    pub shell: String,
    pub page: String,
    pub bg: String,
    pub text: String,
    pub accent: String,
    pub own_accent: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Builtin,
    Custom,
}

/// A theme whose tokens live in the stylesheets (nothing is injected).
#[derive(Debug, Clone, PartialEq)]
pub struct CssBacked {
    pub id: &'static str,
    pub name: &'static str,
    pub mode: Mode,
    pub icon: (&'static str, &'static str),
    pub swatch: (
        &'static str,
        &'static str,
        &'static str,
        &'static str,
        &'static str,
        bool,
    ),
}

/// The CSS-backed built-ins.
pub const CSS_BACKED: &[CssBacked] = &[CssBacked {
    id: "default",
    name: "Slate",
    mode: Mode::Dark,
    icon: ("#0a0a0b", "#fafafa"),
    swatch: ("#0a0a0b", "#121213", "#050506", "#fafafa", "#7fb0ff", false),
}];

impl CssBacked {
    pub fn swatch(&self) -> Swatch {
        let (shell, page, bg, text, accent, own) = self.swatch;
        Swatch {
            shell: shell.into(),
            page: page.into(),
            bg: bg.into(),
            text: text.into(),
            accent: accent.into(),
            own_accent: own,
        }
    }
    pub fn icon(&self) -> Icon {
        Icon {
            field: self.icon.0.into(),
            mark: self.icon.1.into(),
        }
    }
}

/// A derived built-in: an id, a name and a seed.
#[derive(Debug, Clone, PartialEq)]
pub struct BuiltinSeed {
    pub id: &'static str,
    pub name: &'static str,
    pub seed: Seed,
}

/// The derived built-ins, in picker order.
pub fn derived_builtins() -> Vec<BuiltinSeed> {
    let roles = |id, name, mode, base: &str, accent: &str, ink: Option<&str>| BuiltinSeed {
        id,
        name,
        seed: Seed::roles(mode, base, accent, ink),
    };
    let wheel = |id, name, mode, colors: [&str; 3], intensity: f64, grain: f64| BuiltinSeed {
        id,
        name,
        seed: Seed {
            intensity: Some(intensity),
            grain: Some(grain),
            ..Seed::wheel(mode, &colors)
        },
    };
    let (dark, light) = IDENTITY_ACCENT;
    let mut blocks = roles("blocks", "Blocks", Mode::Dark, "#0055bf", "#f2cd37", None);
    blocks.seed.vivid = true;
    vec![
        roles("fog", "Fog", Mode::Light, "#e4e9ee", light, Some("#16202b")),
        roles("harbour", "Harbour", Mode::Dark, "#141b23", dark, None),
        roles(
            "clay",
            "Clay",
            Mode::Light,
            "#efeae2",
            light,
            Some("#2b2419"),
        ),
        roles("dusk", "Dusk", Mode::Dark, "#17151d", dark, None),
        blocks,
        wheel(
            "aurora",
            "Aurora",
            Mode::Dark,
            ["#12a594", "#0091ff", "#6e56cf"],
            0.85,
            0.12,
        ),
        wheel(
            "sunset",
            "Sunset",
            Mode::Dark,
            ["#f76808", "#d6409f", "#6e56cf"],
            0.85,
            0.12,
        ),
        wheel(
            "ember",
            "Ember",
            Mode::Dark,
            ["#e5484d", "#f76808", "#f2cd37"],
            0.85,
            0.12,
        ),
        wheel(
            "meadow",
            "Meadow",
            Mode::Light,
            ["#46a758", "#12a594", "#f2cd37"],
            0.8,
            0.10,
        ),
        wheel(
            "orchid",
            "Orchid",
            Mode::Light,
            ["#8e4ec6", "#d6409f", "#0091ff"],
            0.8,
            0.10,
        ),
    ]
}

/// A stored user theme (`settings.customThemes[]`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CustomTheme {
    #[serde(default)]
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<Seed>,
}

/// Is this a user theme id?
pub fn is_custom(id: &str) -> bool {
    id.starts_with(CUSTOM_PREFIX)
}

/// Do two hex strings name the same colour (case, `#` and 3-digit form
/// ignored)?
pub fn same_hex(a: &str, b: &str) -> bool {
    let n = |h: &str| {
        let v = js::trim(h).replacen('#', "", 1).to_lowercase();
        if v.encode_utf16().count() == 3 && v.is_ascii() {
            v.chars().flat_map(|c| [c, c]).collect()
        } else {
            v
        }
    };
    n(a) == n(b)
}

/// The picker miniature from a full token set.
pub fn swatch_of(tokens: &[(String, String)]) -> Swatch {
    let t = |k: &str| token(tokens, k).unwrap_or("").to_string();
    let accent = t("--accent");
    Swatch {
        shell: t("--shell"),
        page: t("--page"),
        bg: t("--bg"),
        text: t("--text"),
        own_accent: !same_hex(&accent, IDENTITY_ACCENT.0) && !same_hex(&accent, IDENTITY_ACCENT.1),
        accent,
    }
}

/// One entry of the picker list.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeEntry {
    pub id: String,
    pub name: Option<String>,
    pub mode: Mode,
    pub kind: Kind,
    pub swatch: Swatch,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<Seed>,
    /// The seed a theme forked from this one starts from.
    pub wheel_seed: Seed,
}

/// The seed a new theme forked off a theme starts from: its own seed if it
/// is already a wheel seed, else one solved backwards from its swatch.
pub fn wheel_seed_for(mode: Mode, seed: Option<&Seed>, swatch: Option<&Swatch>) -> Seed {
    if let Some(s) = seed {
        if s.is_wheel() {
            return s.clone();
        }
    }
    let ground = swatch.and_then(|s| to_lch(&s.shell)).unwrap_or(Lch::new(
        if mode.is_light() { 0.93 } else { 0.18 },
        0.0,
        0.0,
    ));
    let target = swatch.and_then(|s| to_lch(&s.accent).map(|l| (l, s.accent.clone())));
    let dot =
        |c: f64, h: f64| from_lch(Lch::new(WHEEL_L, js::min(WHEEL_MAX_C, js::max(0.0, c)), h));
    let level = ground_level_for(mode, ground.l);
    let ground_c = js::min(ground.c, GROUND_CHROMA_MAX);
    let attempt = |intensity: f64, extra: Option<Lch>| {
        let mut colors = vec![dot(ground_c / intensity, ground.h)];
        if let Some(e) = extra {
            colors.push(dot(e.c, e.h));
        }
        Seed {
            mode,
            colors: Some(colors),
            intensity: Some(intensity),
            grain: Some(0.0),
            level: Some(level),
            ..Seed::default()
        }
    };
    for intensity in [0.7, 1.0] {
        let s = attempt(intensity, None);
        match &target {
            None => return s,
            Some((_, hex)) => {
                if same_hex(derive(&s).get("--accent").unwrap_or(""), hex) {
                    return s;
                }
            }
        }
    }
    attempt(0.7, target.map(|t| t.0))
}

/// Every theme, in the order the picker shows them. `customs` is the stored
/// `customThemes` list; entries without a seed are skipped.
pub fn all(customs: &[CustomTheme]) -> Vec<ThemeEntry> {
    let mut out = Vec::new();
    for t in CSS_BACKED {
        let swatch = t.swatch();
        out.push(ThemeEntry {
            id: t.id.into(),
            name: Some(t.name.into()),
            mode: t.mode,
            kind: Kind::Builtin,
            wheel_seed: wheel_seed_for(t.mode, None, Some(&swatch)),
            swatch,
            seed: None,
        });
    }
    let mut derived = |id: &str, name: Option<String>, seed: &Seed, kind: Kind| {
        let d = derive(seed);
        let swatch = swatch_of(&d.tokens);
        out.push(ThemeEntry {
            id: id.into(),
            name,
            mode: d.mode,
            kind,
            wheel_seed: wheel_seed_for(d.mode, Some(seed), Some(&swatch)),
            swatch,
            seed: Some(seed.clone()),
        });
    };
    for t in derived_builtins() {
        derived(t.id, Some(t.name.into()), &t.seed, Kind::Builtin);
    }
    for t in customs {
        if let Some(seed) = &t.seed {
            derived(&t.id, t.name.clone(), seed, Kind::Custom);
        }
    }
    out
}

/// Everything the app needs for one theme id. `tokens`/`css` are `None` for
/// a CSS-backed theme; `swatch` is set only for one.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    pub id: String,
    pub name: String,
    pub mode: Mode,
    pub kind: Kind,
    pub tokens: Option<Vec<(String, String)>>,
    pub css: Option<String>,
    pub icon: Icon,
    pub swatch: Option<Swatch>,
}

/// Resolve an id; an unknown id (or a custom one without a seed) falls back
/// to the default theme.
pub fn resolve(id: &str, customs: &[CustomTheme]) -> Resolved {
    if let Some(b) = CSS_BACKED.iter().find(|t| t.id == id) {
        return Resolved {
            id: b.id.into(),
            name: b.name.into(),
            mode: b.mode,
            kind: Kind::Builtin,
            tokens: None,
            css: None,
            icon: b.icon(),
            swatch: Some(b.swatch()),
        };
    }
    if let Some(t) = derived_builtins().into_iter().find(|t| t.id == id) {
        let d = derive(&t.seed);
        return Resolved {
            id: t.id.into(),
            name: t.name.into(),
            mode: d.mode,
            kind: Kind::Builtin,
            css: Some(to_css(
                &d.tokens,
                &format!("html[data-theme=\"{}\"]", t.id),
                Some(d.mode),
            )),
            tokens: Some(d.tokens),
            icon: d.icon,
            swatch: None,
        };
    }
    if is_custom(id) {
        if let Some(c) = customs.iter().find(|t| t.id == id) {
            if let Some(seed) = &c.seed {
                let d = derive(seed);
                let name = c
                    .name
                    .clone()
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| "Custom".into());
                return Resolved {
                    id: c.id.clone(),
                    name,
                    mode: d.mode,
                    kind: Kind::Custom,
                    css: Some(to_css(
                        &d.tokens,
                        &format!("html[data-theme=\"{}\"]", css_escape(&c.id)),
                        Some(d.mode),
                    )),
                    tokens: Some(d.tokens),
                    icon: d.icon,
                    swatch: None,
                };
            }
        }
    }
    resolve("default", customs)
}

/// The theme's mode (decides the native theme source).
pub fn mode_of(id: &str, customs: &[CustomTheme]) -> Mode {
    resolve(id, customs).mode
}

/// The colour a page view paints before the site does.
pub fn page_color_of(id: &str, customs: &[CustomTheme]) -> String {
    let r = resolve(id, customs);
    r.tokens
        .as_deref()
        .and_then(|t| token(t, "--page").map(str::to_string))
        .or_else(|| r.swatch.map(|s| s.page))
        .unwrap_or_else(|| "#121213".into())
}

/// The CSS to inject for `id`, or `""` when the stylesheets carry it.
pub fn theme_css(id: &str, customs: &[CustomTheme]) -> String {
    resolve(id, customs).css.unwrap_or_default()
}

/// Escape `"` and `\` so an id survives inside an attribute selector.
pub fn css_escape(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for c in id.chars() {
        if c == '"' || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// The result of [`prepare_custom`].
#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum Prepared {
    Ok {
        theme: CustomTheme,
        contrast: Option<Contrast>,
    },
    Err {
        errors: Vec<String>,
    },
}

/// Validate and normalise a user theme (`{ name, seed }` as the editor sends
/// it) before it is stored. Only the wheel fields survive. `existing_id`
/// keeps an edited theme's id; otherwise a fresh `custom:` id is made.
pub fn prepare_custom(input: &Value, existing_id: Option<&str>) -> Prepared {
    let empty = serde_json::Map::new();
    let o = input.as_object().unwrap_or(&empty);
    let name_raw = o.get("name").map(js::to_js_string).unwrap_or_default();
    let name: String = {
        let units: Vec<u16> = js::trim(&name_raw).encode_utf16().take(40).collect();
        String::from_utf16_lossy(&units)
    };
    let src = o
        .get("seed")
        .filter(|v| js::truthy(Some(v)))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let clamp = |v: Option<&Value>, d: f64| {
        let n = js::to_number(v);
        if n.is_finite() {
            js::min(1.0, js::max(0.0, n))
        } else {
            d
        }
    };
    let colors: Vec<String> = src
        .get("colors")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(js::to_js_string)
                .filter(|c| {
                    let t = js::trim(c);
                    t.len() == 7
                        && t.starts_with('#')
                        && t[1..].bytes().all(|b| b.is_ascii_hexdigit())
                })
                .take(3)
                .map(|c| js::trim(&c).to_lowercase())
                .collect()
        })
        .unwrap_or_default();
    let positions: Vec<Option<Position>> = src
        .get("positions")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .take(colors.len())
                .map(|p| {
                    // `clamp(p && p.x, 0.5)`: a falsy slot is Number(falsy) = 0.
                    if js::truthy(Some(p)) {
                        let po = p.as_object();
                        Some(Position::new(
                            clamp(po.and_then(|o| o.get("x")), 0.5),
                            clamp(po.and_then(|o| o.get("y")), 0.5),
                        ))
                    } else {
                        Some(Position::new(0.0, 0.0))
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let seed = Seed {
        mode: Mode::parse(src.get("mode").and_then(Value::as_str).unwrap_or("")),
        colors: Some(colors),
        positions: Some(positions),
        intensity: Some(clamp(src.get("intensity"), 0.7)),
        grain: Some(clamp(src.get("grain"), 0.0)),
        level: Some(clamp(src.get("level"), DEFAULT_LEVEL)),
        ..Seed::default()
    };

    let mut errors = Vec::new();
    if name.is_empty() {
        errors.push("a theme needs a name".to_string());
    }
    let v = validate(&seed);
    if !v.ok {
        errors.extend(v.errors);
    }
    if !errors.is_empty() {
        return Prepared::Err { errors };
    }
    Prepared::Ok {
        theme: CustomTheme {
            id: existing_id
                .map(str::to_string)
                .unwrap_or_else(new_custom_id),
            name: Some(name),
            seed: Some(seed),
        },
        contrast: v.contrast,
    }
}

/// `custom:` + base-36 milliseconds + four base-36 characters of noise.
fn new_custom_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let ms = (nanos / 1_000_000) as u64;
    let mut noise = (nanos as u64) ^ 0x9e37_79b9_7f4a_7c15;
    noise ^= noise >> 33;
    noise = noise.wrapping_mul(0xff51_afd7_ed55_8ccd);
    noise ^= noise >> 33;
    let b36 = |mut n: u64, width: Option<usize>| {
        const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
        let mut s = Vec::new();
        loop {
            s.push(D[(n % 36) as usize]);
            n /= 36;
            if n == 0 && width.is_none_or(|w| s.len() >= w) {
                break;
            }
        }
        s.reverse();
        let s = String::from_utf8(s).expect("ascii");
        match width {
            Some(w) => s[s.len() - w..].to_string(),
            None => s,
        }
    };
    format!("{CUSTOM_PREFIX}{}{}", b36(ms, None), b36(noise, Some(4)))
}

/// The house accent for a mode (re-exported for callers of the registry).
pub fn identity_accent(mode: Mode) -> &'static str {
    house_accent(mode)
}
