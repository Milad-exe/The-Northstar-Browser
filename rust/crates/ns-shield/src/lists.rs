//! Filter-list sources, the built-in fallback, and the cache/download logic —
//! ported from `features/ad-blocker.js`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Steven Black's unified hosts, via the jsDelivr mirror (GitHub rate-limits
/// raw fetches per IP across all of GitHub; see ad-blocker.js).
pub const HOSTS_URL: &str = "https://cdn.jsdelivr.net/gh/StevenBlack/hosts@master/hosts";
/// EasyList — primary ABP-format filter list.
pub const EASYLIST_URL: &str = "https://easylist.to/easylist/easylist.txt";
/// EasyPrivacy — tracker / analytics / beacon blocklist.
pub const EASYPRIVACY_URL: &str = "https://easylist.to/easylist/easyprivacy.txt";

/// Cache lifetime before a refresh is due (3 days).
pub const CACHE_TTL: Duration = Duration::from_secs(3 * 24 * 60 * 60);

/// List file format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListFormat {
    Hosts,
    Abp,
}

/// One downloadable list.
#[derive(Debug, Clone, Copy)]
pub struct ListSource {
    pub url: &'static str,
    /// File name under `<data_dir>/adblock/`.
    pub file: &'static str,
    pub format: ListFormat,
    /// A download must be larger than this (bytes) to be accepted.
    pub min_size: usize,
}

/// The three lists, in the order the JS loads them.
pub const SOURCES: [ListSource; 3] = [
    ListSource { url: HOSTS_URL, file: "hosts.txt", format: ListFormat::Hosts, min_size: 50_000 },
    ListSource { url: EASYLIST_URL, file: "easylist.txt", format: ListFormat::Abp, min_size: 100_000 },
    ListSource { url: EASYPRIVACY_URL, file: "easyprivacy.txt", format: ListFormat::Abp, min_size: 50_000 },
];

/// Hardcoded fallback — critical ad / tracker networks, active with zero
/// downloads. Matched on the exact host or its eTLD+1.
pub const HARDCODED: &[&str] = &[
    // Ad infrastructure
    "doubleclick.net", "ad.doubleclick.net", "cm.g.doubleclick.net",
    "stats.g.doubleclick.net", "securepubads.g.doubleclick.net",
    "adtrafficquality.google", "googleadservices.com",
    "googlesyndication.com", "pagead2.googlesyndication.com",
    "tpc.googlesyndication.com", "googletagservices.com",
    // Analytics / tracking
    "google-analytics.com", "analytics.google.com",
    "googletagmanager.com",
    "scorecardresearch.com", "comscore.com", "quantserve.com",
    "chartbeat.com", "chartbeat.net",
    "hotjar.com", "static.hotjar.com",
    "demdex.net", "omtrdc.net",
    // Programmatic ad exchanges
    "adnxs.com", "adnxs.net",
    "pubmatic.com", "rubiconproject.com", "openx.net", "openx.com",
    "casalemedia.com", "appnexus.com", "advertising.com",
    "criteo.com", "criteo.net",
    "amazon-adsystem.com",
    "moatads.com", "ias.com", "integral-ds.com",
    "adsafeprotected.com",
    // Content recommendation / native ads
    "taboola.com", "trc.taboola.com",
    "outbrain.com", "widgets.outbrain.com",
    "revcontent.com",
    // Social trackers
    "connect.facebook.net",
    "tr.snapchat.com",
    "ct.pinterest.com",
    // Misc tracking
    "bluekai.com", "krxd.net",
    "rlcdn.com", "crwdcntrl.net",
    "addthis.com", "sharethis.com",
    "bat.bing.com",
    "mc.yandex.ru",
];

/// Never-block allowlist: media delivery / sign-in / bot-check infrastructure
/// whose absence breaks whole sites. Exact host match (after `www.` strip).
pub const NEVER_BLOCK: &[&str] = &[
    "youtube.com", "youtu.be", "youtube-nocookie.com",
    "googlevideo.com",
    "ytimg.com",
    "yt3.ggpht.com",
    "gstatic.com",
    "accounts.google.com",
    "accounts.youtube.com",
    "googleusercontent.com",
    "challenges.cloudflare.com",
    "hcaptcha.com",
    "recaptcha.net",
    "licensing.bitmovin.com",
];

/// URL substrings for ad paths that slip through host-level blocking.
pub const URL_SUBSTRINGS: &[&str] = &[
    "/pagead/js/",
    "/pagead/viewthroughconversion/",
    "/pagead/landing",
    "/adsense/domains/",
    "/api/stats/ads",
    "/ptracking",
    "/pixel.gif",
    "/beacon.gif",
    "/collect?v=",
    "/gtag/js",
    "/fbevents.js",
    "/clarity.js",
    "/hotjar.com/c/hotjar-",
];

/// `<data_dir>/adblock`.
pub fn cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("adblock")
}

/// Read a cached list; `None` when missing, unreadable or empty (JS `readIf`
/// + the `!!text` "loaded" test).
pub fn read_cached(path: &Path) -> Option<String> {
    match fs::read(path) {
        Ok(bytes) if !bytes.is_empty() => Some(String::from_utf8_lossy(&bytes).into_owned()),
        Ok(_) => None,
        Err(e) => {
            if e.kind() != io::ErrorKind::NotFound {
                log::debug!("adblock: reading {} failed: {e}", path.display());
            }
            None
        }
    }
}

/// True when the file is missing or older than [`CACHE_TTL`] (`_isStale`).
pub fn is_stale(path: &Path) -> bool {
    is_stale_at(path, SystemTime::now())
}

pub(crate) fn is_stale_at(path: &Path, now: SystemTime) -> bool {
    let Ok(meta) = fs::metadata(path) else { return true };
    let Ok(mtime) = meta.modified() else { return true };
    match now.duration_since(mtime) {
        Ok(age) => age > CACHE_TTL,
        Err(_) => false, // mtime in the future → fresh
    }
}

/// Whether a source needs downloading: not loaded (missing/empty) or stale.
pub fn needs_refresh(path: &Path) -> bool {
    read_cached(path).is_none() || is_stale(path)
}

/// Blocking download. Errors (offline, non-200, oversize) come back as `Err`.
pub fn download(url: &str) -> Result<String, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(90)))
        .build()
        .into();
    let mut res = agent.get(url).call().map_err(|e| e.to_string())?;
    if res.status().as_u16() != 200 {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    res.body_mut()
        .with_config()
        .limit(64 * 1024 * 1024)
        .read_to_string()
        .map_err(|e| e.to_string())
}
