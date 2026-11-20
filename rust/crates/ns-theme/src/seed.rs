//! The seed a theme is derived from, in both of the shapes that are stored.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::js;

/// Light or dark. Anything other than the string `"light"` reads as dark.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash)]
pub enum Mode {
    #[default]
    Dark,
    Light,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Dark => "dark",
            Mode::Light => "light",
        }
    }
    pub fn is_light(self) -> bool {
        self == Mode::Light
    }
    /// Reads a mode the way the derivation does: `"light"` or else dark.
    pub fn parse(s: &str) -> Mode {
        if s == "light" {
            Mode::Light
        } else {
            Mode::Dark
        }
    }
}

impl std::fmt::Display for Mode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl Serialize for Mode {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for Mode {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = Value::deserialize(d)?;
        Ok(Mode::parse(v.as_str().unwrap_or("")))
    }
}

/// Where one gradient pool sits, 0..1 in the editor canvas. A coordinate
/// that was absent (or not a number) is NaN, which makes the position fall
/// back to the default spread.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Position {
    pub x: f64,
    pub y: f64,
}

impl Position {
    pub const fn new(x: f64, y: f64) -> Self {
        Position { x, y }
    }
    fn from_json(v: &Value) -> Position {
        let o = v.as_object();
        Position {
            x: js::to_number(o.and_then(|o| o.get("x"))),
            y: js::to_number(o.and_then(|o| o.get("y"))),
        }
    }
}

impl Serialize for Position {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut m = s.serialize_map(Some(2))?;
        m.serialize_entry("x", &num_value(self.x))?;
        m.serialize_entry("y", &num_value(self.y))?;
        m.end()
    }
}

/// A theme seed — either shape:
///
/// * role-based `{ mode, base, accent, ink? }` (plus the built-ins' `vivid`
///   and the optional `depth`), and
/// * wheel `{ mode, colors, positions?, intensity?, level?, grain? }`, the
///   shape every user theme is stored in (`settings.customThemes[].seed`).
///
/// A seed is a wheel seed exactly when `colors` is present as an array
/// ([`Seed::is_wheel`]); fields of the other shape are carried but, as in
/// the original, only `ink`, `vivid`, `depth` and `grain` apply to both.
///
/// Deserialisation is lenient in the same way the original is: colour
/// fields go through `String(v || '')`, numeric fields through `Number(v)`
/// (so `level: null` is level 0 while a missing level is "none"), `vivid`
/// through truthiness, and a `colors` that is not an array means "role
/// seed". Nothing fails to parse; an unusable seed is caught by
/// [`crate::validate`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Seed {
    pub mode: Mode,
    /// Role seed: the ground. Falsy values are `None`.
    pub base: Option<String>,
    /// Role seed: the accent.
    pub accent: Option<String>,
    /// Optional ink hue/chroma for the text steps.
    pub ink: Option<String>,
    /// Lifts the ground's chroma cap and lightness window.
    pub vivid: bool,
    /// 0..1 strength of the per-layer hue/chroma drift (default 0.55).
    pub depth: Option<f64>,
    /// Wheel seed: one to three dots. Entries are kept as given (invalid
    /// ones included) because indices pair them with `positions`.
    pub colors: Option<Vec<String>>,
    /// Wheel seed: where each colour pools. `None` entries are falsy slots.
    pub positions: Option<Vec<Option<Position>>>,
    /// Wheel seed: how much of the picked chroma survives (default 0.7).
    pub intensity: Option<f64>,
    /// Wheel seed: how dark the ground sits, 0..1 across the mode's band.
    pub level: Option<f64>,
    /// Texture over the chrome, 0..1 (default 0).
    pub grain: Option<f64>,
}

impl Seed {
    /// A role-based seed.
    pub fn roles(mode: Mode, base: &str, accent: &str, ink: Option<&str>) -> Seed {
        Seed {
            mode,
            base: Some(base.into()),
            accent: Some(accent.into()),
            ink: ink.map(Into::into),
            ..Seed::default()
        }
    }

    /// A wheel seed with the given dots and nothing else set.
    pub fn wheel<S: AsRef<str>>(mode: Mode, colors: &[S]) -> Seed {
        Seed {
            mode,
            colors: Some(colors.iter().map(|c| c.as_ref().to_string()).collect()),
            ..Seed::default()
        }
    }

    /// Is this the wheel shape (`colors` present as an array)?
    pub fn is_wheel(&self) -> bool {
        self.colors.is_some()
    }

    /// Read a seed from its JSON form, with the original's coercions.
    pub fn from_json(v: &Value) -> Seed {
        let Some(o) = v.as_object() else {
            return Seed::default();
        };
        let color = |k: &str| -> Option<String> {
            let v = o.get(k)?;
            if !js::truthy(Some(v)) {
                return None;
            }
            Some(js::to_js_string(v))
        };
        let nullable_num = |k: &str| -> Option<f64> {
            match o.get(k) {
                None | Some(Value::Null) => None,
                v => Some(js::to_number(v)),
            }
        };
        Seed {
            mode: Mode::parse(o.get("mode").and_then(Value::as_str).unwrap_or("")),
            base: color("base"),
            accent: color("accent"),
            ink: color("ink"),
            vivid: js::truthy(o.get("vivid")),
            depth: nullable_num("depth"),
            colors: o
                .get("colors")
                .and_then(Value::as_array)
                .map(|a| a.iter().map(js::to_js_string).collect()),
            positions: o.get("positions").and_then(Value::as_array).map(|a| {
                a.iter()
                    .map(|p| {
                        if js::truthy(Some(p)) {
                            Some(Position::from_json(p))
                        } else {
                            None
                        }
                    })
                    .collect()
            }),
            intensity: nullable_num("intensity"),
            // `Number.isFinite(Number(seed.level))`: null is 0, absent is NaN.
            level: o.get("level").map(|v| js::to_number(Some(v))),
            grain: nullable_num("grain"),
        }
    }

    /// The JSON form, with absent fields omitted.
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("mode".into(), Value::String(self.mode.as_str().into()));
        if let Some(b) = &self.base {
            m.insert("base".into(), Value::String(b.clone()));
        }
        if let Some(a) = &self.accent {
            m.insert("accent".into(), Value::String(a.clone()));
        }
        if let Some(i) = &self.ink {
            m.insert("ink".into(), Value::String(i.clone()));
        }
        if self.vivid {
            m.insert("vivid".into(), Value::Bool(true));
        }
        if let Some(d) = self.depth {
            m.insert("depth".into(), num_value(d));
        }
        if let Some(c) = &self.colors {
            m.insert(
                "colors".into(),
                Value::Array(c.iter().map(|s| Value::String(s.clone())).collect()),
            );
        }
        if let Some(p) = &self.positions {
            m.insert(
                "positions".into(),
                Value::Array(
                    p.iter()
                        .map(|p| match p {
                            None => Value::Null,
                            Some(p) => serde_json::to_value(p).unwrap_or(Value::Null),
                        })
                        .collect(),
                ),
            );
        }
        if let Some(i) = self.intensity {
            m.insert("intensity".into(), num_value(i));
        }
        if let Some(l) = self.level {
            m.insert("level".into(), num_value(l));
        }
        if let Some(g) = self.grain {
            m.insert("grain".into(), num_value(g));
        }
        Value::Object(m)
    }
}

/// A number as JSON: integral values as integers (as `JSON.stringify`
/// writes them), non-finite as null.
pub(crate) fn num_value(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 9.0e15 {
        Value::from(x as i64)
    } else {
        serde_json::Number::from_f64(x)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

impl<'de> Deserialize<'de> for Seed {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Seed::from_json(&Value::deserialize(d)?))
    }
}

impl Serialize for Seed {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.to_json().serialize(s)
    }
}
