//! The rules that make a derived palette a usable browser rather than a
//! colour scheme — ported from the "Theme derivation" and "Forking a theme"
//! sections of tests/unit.js.

use ns_theme::registry::{self, Prepared};
use ns_theme::*;
use serde_json::json;

fn l_of(hex: &str) -> f64 {
    to_lch(hex).unwrap().l
}

fn roles(mode: Mode, base: &str, accent: &str) -> Derived {
    derive(&Seed::roles(mode, base, accent, None))
}

fn tk<'a>(d: &'a Derived, k: &str) -> &'a str {
    d.get(k).unwrap()
}

#[test]
fn the_ramp_keeps_the_elevation_running_the_right_way() {
    let dark = roles(Mode::Dark, "#0a0a0b", "#e5484d");
    assert!(
        l_of(tk(&dark, "--bg")) < l_of(tk(&dark, "--shell")),
        "a well sits below the shell"
    );
    assert!(
        l_of(tk(&dark, "--shell")) < l_of(tk(&dark, "--page")),
        "the page sits above the shell"
    );
    assert!(
        l_of(tk(&dark, "--page")) < l_of(tk(&dark, "--surface")),
        "cards sit above the page"
    );
    let light = roles(Mode::Light, "#e8e9ec", "#e5484d");
    assert!(
        l_of(tk(&light, "--bg")) < l_of(tk(&light, "--shell")),
        "a well is still the darkest step"
    );
    assert!(
        l_of(tk(&light, "--surface")) < l_of(tk(&light, "--page")),
        "past white, elevation runs the other way"
    );
}

#[test]
fn the_ground_the_user_picked_is_the_ground_they_get() {
    for base in ["#0a0a0b", "#050b14", "#e8e9ec", "#efe1c6"] {
        let mode = if l_of(base) > 0.6 {
            Mode::Light
        } else {
            Mode::Dark
        };
        let t = roles(mode, base, "#e5484d");
        assert_eq!(
            tk(&t, "--shell").to_lowercase(),
            base.to_lowercase(),
            "{base} survives the ramp"
        );
    }
}

#[test]
fn body_text_stays_readable_whatever_ground_is_picked() {
    for base in [
        "#000000", "#ffffff", "#0a0a0b", "#7a3d00", "#123456", "#efe1c6",
    ] {
        for mode in [Mode::Dark, Mode::Light] {
            let t = roles(mode, base, "#e5484d");
            let c = contrast(tk(&t, "--text"), tk(&t, "--page"));
            assert!(c >= 4.5, "{mode} on {base} gives {c:.2}:1");
        }
    }
}

#[test]
fn text_on_the_accent_is_chosen_by_contrast() {
    let yellow = roles(Mode::Dark, "#0a0a0b", "#ffd400");
    assert!(
        contrast(tk(&yellow, "--accent-ink"), tk(&yellow, "--accent")) >= 3.0,
        "dark ink on a yellow accent"
    );
    let navy = roles(Mode::Light, "#efe1c6", "#122c63");
    assert!(
        contrast(tk(&navy, "--accent-ink"), tk(&navy, "--accent")) >= 3.0,
        "light ink on a navy accent"
    );
}

#[test]
fn danger_never_reads_as_the_accent() {
    let t = roles(Mode::Dark, "#0a0a0b", "#e5484d");
    assert_ne!(tk(&t, "--danger"), tk(&t, "--accent"));
    assert!(
        contrast(tk(&t, "--danger"), tk(&t, "--accent")) > 1.2,
        "visibly apart"
    );
}

#[test]
fn an_explicit_ink_keeps_its_character() {
    let dune = derive(&Seed::roles(
        Mode::Light,
        "#efe1c6",
        "#e5484d",
        Some("#122c63"),
    ));
    assert!(
        to_lch(tk(&dune, "--text")).unwrap().c > 0.03,
        "navy ink is still navy"
    );
    let plain = roles(Mode::Light, "#efe1c6", "#e5484d");
    assert!(
        to_lch(tk(&plain, "--text")).unwrap().c < 0.02,
        "no ink chosen → near-neutral"
    );
}

#[test]
fn a_theme_that_cannot_be_read_cannot_be_saved() {
    assert!(!validate(&Seed::roles(Mode::Dark, "not-a-colour", "#e5484d", None)).ok);
    assert!(validate(&Seed::roles(Mode::Dark, "#0a0a0b", "#e5484d", None)).ok);
}

#[test]
fn an_accent_that_vanishes_into_the_page_is_refused() {
    assert!(!validate(&Seed::roles(Mode::Light, "#ffffff", "#fbfbfb", None)).ok);
    assert!(!validate(&Seed::roles(Mode::Dark, "#0a0a0b", "#050505", None)).ok);
    for (mode, base) in [
        (Mode::Dark, "#0a0a0b"),
        (Mode::Dark, "#050b14"),
        (Mode::Light, "#e8e9ec"),
        (Mode::Light, "#efe1c6"),
    ] {
        assert!(
            validate(&Seed::roles(mode, base, "#e5484d", None)).ok,
            "{base} still valid"
        );
    }
}

#[test]
fn a_theme_forked_from_a_built_in_reproduces_its_ground_exactly() {
    for t in registry::all(&[]) {
        if t.id == "blocks" {
            continue; // vivid: out of reach by design
        }
        let forked = derive(&t.wheel_seed);
        assert_eq!(
            tk(&forked, "--shell"),
            t.swatch.shell,
            "{} keeps its ground",
            t.id
        );
        assert_eq!(
            tk(&forked, "--accent"),
            t.swatch.accent,
            "{} keeps its accent",
            t.id
        );
    }
}

#[test]
fn and_the_whole_palette_where_the_wheel_can_express_it() {
    let all = registry::all(&[]);
    for id in ["harbour", "dusk"] {
        let t = all.iter().find(|x| x.id == id).unwrap();
        let src = derive(t.seed.as_ref().unwrap());
        let fork = derive(&t.wheel_seed);
        for (k, v) in &src.tokens {
            assert_eq!(fork.get(k), Some(v.as_str()), "{id} {k}");
        }
    }
}

#[test]
fn the_gradient_wash_pools_each_colour_at_its_position_and_needs_two() {
    let one = derive(&Seed {
        intensity: Some(0.7),
        ..Seed::wheel(Mode::Dark, &["#0091ff"])
    });
    assert_eq!(tk(&one, "--shell-wash"), "none", "one colour is flat");

    let seed = Seed {
        positions: Some(vec![
            Some(Position::new(0.2, 0.3)),
            Some(Position::new(0.75, 0.6)),
        ]),
        intensity: Some(0.8),
        ..Seed::wheel(Mode::Dark, &["#0091ff", "#f2cd37"])
    };
    let wash = derive(&seed).get("--shell-wash").unwrap().to_string();
    assert_eq!(
        wash.matches("radial-gradient").count(),
        2,
        "a layer per colour"
    );
    assert!(
        wash.contains("at 20.0% 30.0%"),
        "first pool at its position"
    );
    assert!(
        wash.contains("at 75.0% 60.0%"),
        "second pool at its position"
    );

    let no_pos = derive(&Seed::wheel(Mode::Dark, &["#0091ff", "#f2cd37"]))
        .get("--shell-wash")
        .unwrap()
        .to_string();
    assert!(
        no_pos.matches("at 0.0% 0.0%").count() < 2,
        "defaults are spread, not stacked"
    );

    let pos = positions_for(
        &["#000", "#111", "#222"],
        Some(&[Some(Position::new(5.0, -2.0))]),
    );
    assert_eq!(pos.len(), 3, "one entry per colour");
    assert_eq!(
        pos[0],
        Position::new(1.0, 0.0),
        "out-of-range positions clamp to 0..1"
    );
}

#[test]
fn a_fork_is_never_vivid_and_says_so_by_being_quieter() {
    let all = registry::all(&[]);
    let blocks = all.iter().find(|t| t.id == "blocks").unwrap();
    let fork = derive(&blocks.wheel_seed);
    let f = to_lch(tk(&fork, "--shell")).unwrap();
    let b = to_lch(&blocks.swatch.shell).unwrap();
    assert!(f.c < b.c, "the fork is less saturated than Blocks");
    assert!((f.h - b.h).abs() < 10.0, "but it is the same blue");
}

#[test]
fn every_fork_is_a_palette_that_can_be_saved() {
    for t in registry::all(&[]) {
        assert!(
            validate(&t.wheel_seed).ok,
            "{} forks to something legible",
            t.id
        );
    }
}

#[test]
fn a_seed_with_no_level_derives_exactly_as_it_did_before_level_existed() {
    let hue = to_lch("#3a6ea5").unwrap();
    let dot = from_lch(Lch::new(WHEEL_L, hue.c.min(0.16), hue.h));
    let legacy = Seed {
        intensity: Some(0.7),
        grain: Some(0.0),
        ..Seed::wheel(Mode::Dark, &[dot])
    };
    let old = derive(&legacy);
    let now = derive(&Seed {
        level: Some(DEFAULT_LEVEL),
        ..legacy
    });
    assert_eq!(
        tk(&now, "--shell"),
        tk(&old, "--shell"),
        "the default level is where a level-less seed already sat"
    );
}

#[test]
fn level_moves_the_ground_across_the_mode_band_and_only_the_ground() {
    let seed = |l: f64| Seed {
        intensity: Some(0.7),
        grain: Some(0.0),
        level: Some(l),
        ..Seed::wheel(Mode::Dark, &["#3a6ea5"])
    };
    let dark = derive(&seed(0.0));
    let light = derive(&seed(1.0));
    assert!(
        l_of(tk(&dark, "--shell")) < l_of(tk(&light, "--shell")),
        "level 0 is the darker ground"
    );
    assert_eq!(
        tk(&dark, "--accent"),
        tk(&light, "--accent"),
        "the accent does not follow the ground"
    );
    for t in [&dark, &light] {
        assert!(
            l_of(tk(t, "--bg")) < l_of(tk(t, "--shell")),
            "a well sits below the shell"
        );
        assert!(
            l_of(tk(t, "--shell")) < l_of(tk(t, "--page")),
            "the page sits above the shell"
        );
    }
}

#[test]
fn a_user_theme_keeps_its_level_through_a_save() {
    let prepared = registry::prepare_custom(
        &json!({ "name": "Test", "seed": { "mode": "dark", "colors": ["#3a6ea5"], "intensity": 0.7, "grain": 0, "level": 0.82 } }),
        None,
    );
    let Prepared::Ok { theme, .. } = prepared else {
        panic!("not ok")
    };
    assert_eq!(theme.seed.unwrap().level, Some(0.82));
    let bare = registry::prepare_custom(
        &json!({ "name": "Test", "seed": { "mode": "dark", "colors": ["#3a6ea5"] } }),
        None,
    );
    let Prepared::Ok { theme, .. } = bare else {
        panic!("not ok")
    };
    assert_eq!(theme.seed.unwrap().level, Some(DEFAULT_LEVEL));
}

#[test]
fn each_theme_sheet_declares_its_color_scheme() {
    for t in registry::all(&[]) {
        let r = registry::resolve(&t.id, &[]);
        let Some(css) = r.css else { continue };
        assert!(
            css.contains(&format!("color-scheme:{}", r.mode)),
            "{} sheet says color-scheme:{}",
            t.id,
            r.mode
        );
    }
}

#[test]
fn seeds_deserialise_from_stored_json() {
    let wheel: Seed = serde_json::from_str(
        r##"{"mode":"light","colors":["#3a6ea5","#f2cd37"],"positions":[{"x":0.2,"y":0.3},null],"intensity":0.8,"grain":0.1,"level":null}"##,
    )
    .unwrap();
    assert!(wheel.is_wheel());
    assert_eq!(wheel.mode, Mode::Light);
    assert_eq!(wheel.positions.as_ref().unwrap()[1], None);
    assert_eq!(
        wheel.level,
        Some(0.0),
        "Number(null) is 0, so a null level is level 0"
    );
    let role: Seed =
        serde_json::from_str(r##"{"mode":"dark","base":"#141b23","accent":"#7fb0ff","vivid":1}"##)
            .unwrap();
    assert!(!role.is_wheel() && role.vivid);
    assert_eq!(
        serde_json::to_value(&role).unwrap(),
        json!({"mode":"dark","base":"#141b23","accent":"#7fb0ff","vivid":true})
    );
    // A missing or unknown mode is dark; nothing fails to parse.
    let odd: Seed = serde_json::from_str(r#"{"mode":7,"colors":"nope"}"#).unwrap();
    assert_eq!(odd.mode, Mode::Dark);
    assert!(!odd.is_wheel());
}

#[test]
fn hex_helpers_round_trip() {
    assert_eq!(hex_to_rgb("#fff"), Some([1.0, 1.0, 1.0]));
    assert_eq!(hex_to_rgb(" 000000 "), Some([0.0, 0.0, 0.0]));
    assert_eq!(hex_to_rgb("#12345"), None);
    assert_eq!(rgb_to_hex([1.2, 0.5, -0.1]), "#ff8000");
    assert!((contrast("#000000", "#ffffff") - 21.0).abs() < 1e-12);
    assert_eq!(luminance("nope"), 0.0);
    assert_eq!(ground_level_for(Mode::Dark, 0.18), 0.5);
    assert_eq!(to_css(&[("--a".into(), "1".into())], "x", None), "x{--a:1}");
}
