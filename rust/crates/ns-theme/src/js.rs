//! The handful of JavaScript number semantics the derivation depends on.
//!
//! The token strings are compared byte for byte with what the original
//! derivation produced, so anything that turns a number into text, or that
//! behaves differently from Rust's std on NaN or ties, is reproduced here:
//! `Number.prototype.toString`, `toFixed`, `Math.round`, `Math.min/max`,
//! `Math.hypot`, `String.prototype.trim` and the `Number()` coercion.

use serde_json::Value;

/// `String(n)` for a JS number: shortest round-trip digits, with JS's choice
/// between fixed and exponential notation.
pub fn num_to_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    if x == 0.0 {
        return "0".into();
    }
    let neg = x < 0.0;
    // `{:e}` gives the shortest round-trip digits: "d.ddddde<exp>".
    let s = format!("{:e}", x.abs());
    let (mant, exp) = s.split_once('e').expect("exponent form");
    let exp: i32 = exp.parse().expect("exponent");
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1;
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        let e = n - 1;
        out.push(if e < 0 { '-' } else { '+' });
        out.push_str(&e.abs().to_string());
    }
    out
}

/// `x.toFixed(digits)`: rounds the exact binary value, ties away from zero
/// (Rust's `{:.N}` rounds ties to even, which differs on exactly
/// representable halves such as `12.25`).
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return num_to_string(x);
    }
    let neg = x < 0.0;
    // The exact decimal expansion of an f64 never needs more than 1074
    // fractional digits.
    let exact = format!("{:.1100}", x.abs());
    let (int_part, frac) = exact.split_once('.').expect("fraction");
    let mut kept: Vec<u8> = int_part.bytes().chain(frac.bytes().take(digits)).collect();
    let round_up = frac.as_bytes().get(digits).is_some_and(|d| *d >= b'5');
    if round_up {
        let mut i = kept.len();
        loop {
            if i == 0 {
                kept.insert(0, b'1');
                break;
            }
            i -= 1;
            if kept[i] == b'9' {
                kept[i] = b'0';
            } else {
                kept[i] += 1;
                break;
            }
        }
    }
    let int_len = kept.len() - digits;
    let mut out = String::new();
    // JS keeps the sign of a negative value even when it rounds to zero.
    if neg {
        out.push('-');
    }
    out.push_str(std::str::from_utf8(&kept[..int_len]).expect("ascii"));
    if digits > 0 {
        out.push('.');
        out.push_str(std::str::from_utf8(&kept[int_len..]).expect("ascii"));
    }
    out
}

/// `Number(n.toFixed(p))` — the `round` helper the derivation uses.
pub fn round_to(n: f64, p: usize) -> f64 {
    if !n.is_finite() {
        return n;
    }
    to_fixed(n, p).parse().unwrap_or(f64::NAN)
}

/// `Math.round`: halves go toward +Infinity.
pub fn math_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

/// `Math.min` of two: NaN if either is NaN.
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

/// `Math.max` of two: NaN if either is NaN.
pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// `x < 0 ? 0 : x > 1 ? 1 : x` — NaN passes through.
pub fn clamp01(x: f64) -> f64 {
    x.clamp(0.0, 1.0)
}

/// `Math.hypot(a, b)` exactly as the engine computes it: scaled by the
/// larger magnitude and Kahan-summed (not the libm `hypot`).
pub fn hypot(a: f64, b: f64) -> f64 {
    let mut max = 0.0f64;
    let mut nan = false;
    let mut abs = [0.0f64; 2];
    for (i, v) in [a, b].into_iter().enumerate() {
        if v.is_nan() {
            nan = true;
        } else {
            abs[i] = v.abs();
            if abs[i] > max {
                max = abs[i];
            }
        }
    }
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if nan {
        return f64::NAN;
    }
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0f64;
    let mut compensation = 0.0f64;
    for v in abs {
        let n = v / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `Number(v)` for a JSON value (`missing` is `undefined`).
pub fn to_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => string_to_number(s),
        Some(Value::Array(a)) => match a.len() {
            0 => 0.0,
            1 => string_to_number(&to_js_string(&a[0])),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn string_to_number(s: &str) -> f64 {
    let t = trim(s);
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let radix = |p: &str, r: u32| -> Option<f64> {
        let body = t
            .strip_prefix(p)
            .or_else(|| t.strip_prefix(&p.to_uppercase()))?;
        if body.is_empty() {
            return Some(f64::NAN);
        }
        let mut acc = 0.0f64;
        for c in body.chars() {
            match c.to_digit(r) {
                Some(d) => acc = acc * r as f64 + d as f64,
                None => return Some(f64::NAN),
            }
        }
        Some(acc)
    };
    if let Some(v) = radix("0x", 16)
        .or_else(|| radix("0o", 8))
        .or_else(|| radix("0b", 2))
    {
        return v;
    }
    // A JS numeric literal: digits, one point, an optional exponent. Rust's
    // parser also takes "inf"/"nan", which JS does not.
    let ok = t
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    if !ok {
        return f64::NAN;
    }
    t.parse().unwrap_or(f64::NAN)
}

/// `String(v || '')` — what the derivation does to anything it treats as a
/// hex colour.
pub fn to_js_string(v: &Value) -> String {
    match v {
        Value::Null | Value::Bool(false) => String::new(),
        Value::Bool(true) => "true".into(),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if f == 0.0 || f.is_nan() {
                String::new()
            } else {
                num_to_string(f)
            }
        }
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|e| match e {
                Value::Null => String::new(),
                Value::Bool(false) => "false".into(),
                Value::Number(n) => num_to_string(n.as_f64().unwrap_or(f64::NAN)),
                other => to_js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JS truthiness of a JSON value.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_like_js() {
        assert_eq!(num_to_string(0.1), "0.1");
        assert_eq!(num_to_string(1.0), "1");
        assert_eq!(num_to_string(0.000001), "0.000001");
        assert_eq!(num_to_string(1e-7), "1e-7");
        assert_eq!(num_to_string(1.5e-7), "1.5e-7");
        assert_eq!(num_to_string(1e21), "1e+21");
        assert_eq!(
            num_to_string(123456789012345680000.0),
            "123456789012345680000"
        );
        assert_eq!(num_to_string(-2.5), "-2.5");
        assert_eq!(num_to_string(0.1 + 0.2), "0.30000000000000004");
    }

    #[test]
    fn to_fixed_rounds_ties_up() {
        assert_eq!(to_fixed(12.25, 1), "12.3");
        assert_eq!(to_fixed(1.005, 2), "1.00"); // 1.005 is below the tie in binary
        assert_eq!(to_fixed(0.5, 0), "1");
        assert_eq!(to_fixed(99.95, 1), "100.0"); // 99.95 is above the tie in binary
        assert_eq!(to_fixed(20.0, 1), "20.0");
        assert_eq!(to_fixed(-0.04, 1), "-0.0");
        assert_eq!(math_round(2.5), 3.0);
        assert_eq!(math_round(-2.5), -2.0);
    }
}
