//! Golden parity with the original derivation. `fixtures/golden.json` was
//! produced by running the JavaScript modules over a grid of seeds; every
//! string must match byte for byte.

use ns_theme::registry::{self, CustomTheme, Prepared};
use ns_theme::*;
use serde_json::Value;

fn golden() -> Value {
    let text = include_str!("fixtures/golden.json");
    serde_json::from_str(text).expect("golden.json parses")
}

/// Structural equality with numbers compared as f64 (JSON integers and
/// floats with the same value are equal, as they are in JS).
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        _ => a == b,
    }
}

#[test]
fn derive_to_css_and_validate_match_the_original() {
    let g = golden();
    let cases = g["cases"].as_array().unwrap();
    assert!(cases.len() >= 40);
    let mut failures = Vec::new();
    for (i, c) in cases.iter().enumerate() {
        let seed = Seed::from_json(&c["seed"]);
        let d = derive(&seed);
        if d.mode.as_str() != c["mode"].as_str().unwrap() {
            failures.push(format!("case {i}: mode"));
        }
        let want: Vec<(String, String)> = c["tokens"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                (
                    p[0].as_str().unwrap().to_string(),
                    p[1].as_str().unwrap().to_string(),
                )
            })
            .collect();
        if d.tokens.len() != want.len() {
            failures.push(format!(
                "case {i}: {} tokens, want {}",
                d.tokens.len(),
                want.len()
            ));
        }
        for (got, want) in d.tokens.iter().zip(&want) {
            if got != want {
                failures.push(format!(
                    "case {i} {}: got {:?} want {:?} (seed {})",
                    want.0, got.1, want.1, c["seed"]
                ));
            }
        }
        if d.icon.field != c["icon"]["field"].as_str().unwrap()
            || d.icon.mark != c["icon"]["mark"].as_str().unwrap()
        {
            failures.push(format!("case {i}: icon"));
        }
        let css = to_css(&d.tokens, DEFAULT_SELECTOR, Some(d.mode));
        if css != c["css"].as_str().unwrap() {
            failures.push(format!("case {i}: css"));
        }
        if to_css(&d.tokens, DEFAULT_SELECTOR, None) != c["css_nomode"].as_str().unwrap() {
            failures.push(format!("case {i}: css without mode"));
        }
        let v = serde_json::to_value(validate(&seed)).unwrap();
        if !same(&v, &c["validate"]) {
            failures.push(format!("case {i}: validate got {v} want {}", c["validate"]));
        }
    }
    assert!(
        failures.is_empty(),
        "{} mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn colour_conversions_match_the_original() {
    let g = golden();
    let mut hex_failures = Vec::new();
    let mut worst = 0.0f64;
    for e in g["lch"].as_array().unwrap() {
        let hex = e["hex"].as_str().unwrap();
        let c = to_lch(hex).unwrap();
        for (got, key) in [(c.l, "L"), (c.c, "C"), (c.h, "h"), (luminance(hex), "lum")] {
            let want = e[key].as_f64().unwrap();
            worst = worst.max((got - want).abs());
        }
        if from_lch(c) != e["back"].as_str().unwrap() {
            hex_failures.push(format!("{hex} back"));
        }
        let shifted = Lch::new(c.l * 0.9 + 0.05, c.c * 1.3 + 0.01, (c.h + 37.0) % 360.0);
        if from_lch(shifted) != e["shifted"].as_str().unwrap() {
            hex_failures.push(format!("{hex} shifted"));
        }
    }
    assert!(hex_failures.is_empty(), "{hex_failures:?}");
    // cbrt, atan2, sin, cos and hypot are bit-exact ports; pow is the
    // platform's, as it is for the engine, so allow a last-bit difference.
    assert!(worst < 1e-15, "worst float difference {worst:e}");
}

#[test]
fn gradient_css_matches_the_original() {
    let g = golden();
    for e in g["grad"].as_array().unwrap() {
        let colors: Vec<String> = e["colors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c.as_str().unwrap().into())
            .collect();
        let positions: Option<Vec<Option<Position>>> = e["positions"].as_array().map(|a| {
            a.iter()
                .map(|p| {
                    Some(Position::new(
                        p["x"].as_f64().unwrap(),
                        p["y"].as_f64().unwrap(),
                    ))
                })
                .collect()
        });
        let mode = Mode::parse(e["mode"].as_str().unwrap());
        let css = gradient_css(&colors, positions.as_deref(), mode, e["intensity"].as_f64());
        assert_eq!(css, e["css"].as_str().unwrap());
    }
}

#[test]
fn the_registry_matches_the_original() {
    let g = golden();
    let want = g["all"].as_array().unwrap();
    let got = registry::all(&[]);
    assert_eq!(got.len(), want.len());
    for (t, w) in got.iter().zip(want) {
        assert_eq!(t.id, w["id"].as_str().unwrap());
        assert_eq!(t.name.as_deref(), w["name"].as_str());
        assert_eq!(t.mode.as_str(), w["mode"].as_str().unwrap());
        let tv = serde_json::to_value(t).unwrap();
        for k in ["kind", "swatch", "wheelSeed"] {
            assert!(
                same(&tv[k], &w[k]),
                "{} {k}: got {} want {}",
                t.id,
                tv[k],
                w[k]
            );
        }
        if let Some(seed) = w.get("seed") {
            assert!(
                same(&tv["seed"], seed),
                "{} seed: got {} want {}",
                t.id,
                tv["seed"],
                seed
            );
        }
        let css = registry::resolve(&t.id, &[]).css;
        assert_eq!(css.as_deref(), w["css"].as_str(), "{} css", t.id);
    }
}

#[test]
fn prepare_custom_matches_the_original() {
    let g = golden();
    for e in g["prepared"].as_array().unwrap() {
        let out = registry::prepare_custom(&e["input"], Some("custom:fixed"));
        let want = &e["out"];
        match out {
            Prepared::Ok { theme, contrast } => {
                assert_eq!(want["ok"], Value::Bool(true));
                let tv = serde_json::to_value(&theme).unwrap();
                assert!(same(&tv, &want["theme"]), "got {tv} want {}", want["theme"]);
                let cv = serde_json::to_value(contrast).unwrap();
                assert!(
                    same(&cv, &want["contrast"]),
                    "got {cv} want {}",
                    want["contrast"]
                );
            }
            Prepared::Err { errors } => {
                assert_eq!(want["ok"], Value::Bool(false));
                assert_eq!(serde_json::to_value(errors).unwrap(), want["errors"]);
            }
        }
    }
}

#[test]
fn custom_themes_resolve_from_stored_json() {
    let stored: Vec<CustomTheme> = serde_json::from_str(
        r##"[{"id":"custom:a\"b","name":"Mine","seed":{"mode":"light","colors":["#3a6ea5"],"positions":[],"intensity":0.7,"grain":0,"level":0.5}},
             {"id":"custom:noseed","name":"Broken"}]"##,
    )
    .unwrap();
    let r = registry::resolve("custom:a\"b", &stored);
    assert_eq!(r.kind, registry::Kind::Custom);
    assert!(r
        .css
        .as_deref()
        .unwrap()
        .starts_with("html[data-theme=\"custom:a\\\"b\"]{--shell:"));
    assert!(r.css.as_deref().unwrap().ends_with(";color-scheme:light}"));
    // No seed → the default theme, which has nothing to inject.
    assert_eq!(registry::resolve("custom:noseed", &stored).id, "default");
    assert_eq!(registry::theme_css("nope", &stored), "");
    assert_eq!(registry::page_color_of("default", &stored), "#121213");
    assert_eq!(registry::all(&stored).len(), registry::all(&[]).len() + 1);
    let fresh = registry::prepare_custom(
        &serde_json::json!({"name": "X", "seed": {"colors": ["#3a6ea5"]}}),
        None,
    );
    match fresh {
        Prepared::Ok { theme, .. } => {
            assert!(registry::is_custom(&theme.id) && theme.id.len() > 11)
        }
        Prepared::Err { errors } => panic!("{errors:?}"),
    }
}
