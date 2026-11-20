//! Northstar themes: a whole token set from three decisions.
//!
//! A port of `features/theme-derive.js` and the pure parts of
//! `features/themes.js`. Every output string — hex colours, `rgba(...)`
//! values, the gradient wash, the CSS rule — is byte-identical to the
//! original, including how numbers are printed (`String(n)`, `toFixed`).
//! The derivation works in OKLCH: a ground sets the level, the ramp sets how
//! far apart the layers sit, text solves for its contrast floor, and the
//! accent is the only saturated thing on screen.
//!
//! # Seeds
//!
//! [`Seed`] holds both stored shapes and deserialises from the exact JSON
//! the original accepts (`settings.customThemes[].seed`):
//!
//! * role-based `{ mode, base, accent, ink?, vivid?, depth? }`
//! * wheel `{ mode, colors, positions?, intensity?, level?, grain? }`
//!
//! # Derivation
//!
//! * [`derive`]`(&Seed) -> Derived { mode, tokens: Vec<(String, String)>, icon }`
//!   — tokens in the original's order (`--shell` … `--light-pool`,
//!   `--shell-wash`, `--grain`).
//! * [`to_css`]`(&tokens, selector, Option<Mode>) -> String` — one rule,
//!   `selector{k:v;…}` plus `color-scheme:<mode>` when a mode is given
//!   ([`DEFAULT_SELECTOR`] is the original's default selector).
//! * [`validate`]`(&Seed) -> Validation { ok, errors, contrast: Option<Contrast> }`
//! * [`gradient_css`]`(colors, Option<&[Option<Position>]>, Mode, Option<f64>) -> String`
//! * [`positions_for`]`(colors, Option<&[Option<Position>]>) -> Vec<Position>`
//! * [`ground_level_for`]`(Mode, l) -> f64`
//! * [`roles_from_colors`]`(&Seed) -> Option<WheelRoles { base, accent, picked, intensity }>`
//!
//! # Colour helpers
//!
//! [`hex_to_rgb`], [`rgb_to_hex`], [`rgb_to_oklab`], [`oklab_to_rgb`],
//! [`to_lch`], [`from_lch`] (gamut-mapped), [`luminance`], [`contrast`],
//! [`rgba`].
//!
//! # Registry
//!
//! [`registry`] carries the built-in list ([`registry::CSS_BACKED`],
//! [`registry::derived_builtins`]), [`registry::all`], [`registry::resolve`],
//! [`registry::wheel_seed_for`] (the fork seed solved backwards from a
//! swatch), [`registry::prepare_custom`] and friends. Persistence is the
//! caller's: pass the stored `customThemes` list in as
//! `&[registry::CustomTheme]`.
//!
//! The constants (`RAMP_*`, `L_WINDOW_*`, `WHEEL_L`, `GROUND_L_*`,
//! `DEFAULT_LEVEL`, `GROUND_CHROMA_MAX`, `DEFAULT_POS`, `HOUSE_ACCENT_*`) are
//! the original's, unchanged.

mod color;
mod derive;
mod js;
mod math;
pub mod registry;
mod seed;

pub use color::{
    contrast, from_lch, hex_to_rgb, luminance, oklab_to_rgb, rgb_to_hex, rgb_to_oklab, rgba,
    to_lch, Lch, Rgb,
};
pub use derive::*;
pub use js::{num_to_string as js_number_string, to_fixed as js_to_fixed};
pub use seed::{Mode, Position, Seed};
