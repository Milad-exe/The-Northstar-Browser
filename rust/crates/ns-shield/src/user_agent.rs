//! User-agent strategy, ported from `features/user-agent.js`.
//!
//! Northstar runs on Chromium, so it presents as Chrome — matching the engine
//! sites observe. The version comes from the embedded Chromium (WebView2
//! reports its own), and Chrome zeroes the minor parts in its UA. Client-hint
//! brands name the engine and this browser, never another vendor's product.

/// Used when the runtime does not report a version (same default as the JS).
pub const DEFAULT_CHROMIUM_VERSION: &str = "140.0.0.0";

/// The OS token family a UA is generated for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    MacOs,
    LinuxX64,
    LinuxArm64,
}

impl Platform {
    /// The platform this binary was built for.
    pub fn current() -> Platform {
        if cfg!(target_os = "windows") {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::MacOs
        } else if cfg!(target_arch = "aarch64") {
            Platform::LinuxArm64
        } else {
            Platform::LinuxX64
        }
    }

    /// The parenthesised platform token of the UA string.
    pub fn ua_token(self) -> &'static str {
        match self {
            // Chrome freezes the macOS version at 10_15_7 in its UA.
            Platform::MacOs => "Macintosh; Intel Mac OS X 10_15_7",
            Platform::Windows => "Windows NT 10.0; Win64; x64",
            Platform::LinuxArm64 => "X11; Linux aarch64",
            Platform::LinuxX64 => "X11; Linux x86_64",
        }
    }

    /// `Sec-CH-UA-Platform` value (quoted, as sent on the wire).
    pub fn sec_ch_ua_platform(self) -> &'static str {
        match self {
            Platform::MacOs => "\"macOS\"",
            Platform::Windows => "\"Windows\"",
            Platform::LinuxX64 | Platform::LinuxArm64 => "\"Linux\"",
        }
    }
}

/// Major version of a Chromium version string ("131.0.2903.70" → "131").
/// Empty or malformed input falls back to [`DEFAULT_CHROMIUM_VERSION`].
pub fn chrome_major(chromium_version: &str) -> String {
    let major = chromium_version.trim().split('.').next().unwrap_or("");
    if !major.is_empty() && major.chars().all(|c| c.is_ascii_digit()) {
        major.to_string()
    } else {
        DEFAULT_CHROMIUM_VERSION.split('.').next().unwrap_or("140").to_string()
    }
}

/// The Chrome-like UA for the current platform.
pub fn generate(chromium_version: &str) -> String {
    generate_for(Platform::current(), chromium_version)
}

/// The Chrome-like UA for a given platform.
pub fn generate_for(platform: Platform, chromium_version: &str) -> String {
    format!(
        "Mozilla/5.0 ({}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{}.0.0.0 Safari/537.36",
        platform.ua_token(),
        chrome_major(chromium_version)
    )
}

/// Client-hint brand list: (brand, version).
pub fn brands(chromium_version: &str) -> Vec<(String, String)> {
    let major = chrome_major(chromium_version);
    vec![
        ("Chromium".to_string(), major.clone()),
        ("Northstar".to_string(), major),
        ("Not=A?Brand".to_string(), "24".to_string()),
    ]
}

/// `Sec-CH-UA` header value.
pub fn sec_ch_ua(chromium_version: &str) -> String {
    brands(chromium_version)
        .iter()
        .map(|(b, v)| format!("\"{b}\";v=\"{v}\""))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Rewrite (never strip) the client-hint headers present on a request so they
/// match the UA. Returns the header edits to apply (name as received, new
/// value). Headers that are absent are not added — same as the JS.
pub fn client_hint_edits(
    headers: &[(String, String)],
    chromium_version: &str,
    platform: Platform,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (name, value) in headers {
        let new = match name.to_ascii_lowercase().as_str() {
            "sec-ch-ua" => sec_ch_ua(chromium_version),
            "sec-ch-ua-platform" => platform.sec_ch_ua_platform().to_string(),
            "sec-ch-ua-mobile" => "?0".to_string(),
            _ => continue,
        };
        if &new != value {
            out.push((name.clone(), new));
        }
    }
    out
}
