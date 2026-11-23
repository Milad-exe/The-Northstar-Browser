//! Windows toasts for web notifications (WinRT `ToastNotificationManager`),
//! under the app's own id (features/process.rs `APP_USER_MODEL_ID`) so they
//! carry Northstar's name and icon. The installed build's Start menu
//! shortcut makes that id known to Windows; for a run without it (a dev
//! build) [`register`] names it in the user's registry.

use std::path::Path;

use serde_json::json;
use windows::{
    core::HSTRING,
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{ToastDismissalReason, ToastDismissedEventArgs, ToastFailedEventArgs, ToastNotification, ToastNotificationManager, ToastNotifier},
};

use super::Toast;
use crate::{
    app::{post, Proxy},
    event::UserEvent,
    features::process::APP_USER_MODEL_ID,
};

/// All of the browser's toasts share one group; each has its own tag.
const GROUP: &str = "web";

/// A toast on screen (or in the notification centre).
pub struct Shown {
    notifier: ToastNotifier,
    toast: ToastNotification,
}

fn escape(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .fold(String::new(), |mut o, c| {
            match c {
                '&' => o.push_str("&amp;"),
                '<' => o.push_str("&lt;"),
                '>' => o.push_str("&gt;"),
                '"' => o.push_str("&quot;"),
                '\'' => o.push_str("&apos;"),
                c => o.push(c),
            }
            o
        })
}

/// The toast's content: title, body, the site as attribution, and the
/// site's image in place of the app logo.
pub fn xml(t: &Toast) -> String {
    let mut x = String::from(if t.long { r#"<toast duration="long">"# } else { "<toast>" });
    x.push_str(r#"<visual><binding template="ToastGeneric">"#);
    x.push_str(&format!("<text>{}</text>", escape(&t.title)));
    if !t.body.is_empty() {
        x.push_str(&format!("<text>{}</text>", escape(&t.body)));
    }
    x.push_str(&format!(r#"<text placement="attribution">{}</text>"#, escape(&t.site)));
    if let Some(img) = &t.image {
        let src = url::Url::from_file_path(img).map(|u| u.to_string()).unwrap_or_default();
        if !src.is_empty() {
            x.push_str(&format!(r#"<image placement="appLogoOverride" src="{}"/>"#, escape(&src)));
        }
    }
    x.push_str("</binding></visual>");
    if t.silent {
        x.push_str(r#"<audio silent="true"/>"#);
    }
    x.push_str("</toast>");
    x
}

fn tell(proxy: &Proxy, kind: &str, key: u64, reason: &str) {
    post(proxy, UserEvent::Feature("notify", kind.into(), json!({"key": key, "reason": reason})));
}

/// Show toast `t`; what becomes of it is posted back as a "notify" feature
/// event for `key`.
pub fn show(t: &Toast, key: u64, proxy: Proxy) -> windows::core::Result<Shown> {
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(xml(t)))?;
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    toast.SetTag(&HSTRING::from(t.tag.as_str()))?;
    toast.SetGroup(&HSTRING::from(GROUP))?;
    let p = proxy.clone();
    toast.Activated(&TypedEventHandler::<ToastNotification, windows::core::IInspectable>::new(move |_, _| {
        tell(&p, "activated", key, "");
        Ok(())
    }))?;
    let p = proxy.clone();
    toast.Dismissed(&TypedEventHandler::<ToastNotification, ToastDismissedEventArgs>::new(move |_, args| {
        let reason = match args.as_ref().and_then(|a| a.Reason().ok()) {
            Some(ToastDismissalReason::ApplicationHidden) => "app",
            Some(ToastDismissalReason::TimedOut) => "timeout",
            _ => "user",
        };
        tell(&p, "dismissed", key, reason);
        Ok(())
    }))?;
    toast.Failed(&TypedEventHandler::<ToastNotification, ToastFailedEventArgs>::new(move |_, args| {
        let code = args.as_ref().and_then(|a| a.ErrorCode().ok());
        log::warn!("notify: the toast failed: {code:?}");
        tell(&proxy, "failed", key, "");
        Ok(())
    }))?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_USER_MODEL_ID))?;
    notifier.Show(&toast)?;
    Ok(Shown { notifier, toast })
}

/// Take a toast off the screen and out of the notification centre.
pub fn hide(s: &Shown) {
    if let Err(e) = s.notifier.Hide(&s.toast) {
        // Already gone (clicked, or cleared from the notification centre).
        log::debug!("notify: hide: {e}");
    }
}

/// Name the app's id for Windows (`HKCU\Software\Classes\AppUserModelId\<id>`:
/// its display name and icon), so toasts from a run without the installer's
/// Start menu shortcut show as Northstar's too. The icon is written to `dir`.
/// The uninstaller removes the key (ns-setup win.rs).
pub fn register(dir: &Path) {
    use windows::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    let icon = dir.join("northstar.png");
    match crate::app::window_icon() {
        Some(png) => {
            if let Err(e) = std::fs::create_dir_all(dir).and_then(|_| std::fs::write(&icon, png)) {
                log::warn!("notify: {}: {e}", icon.display());
            }
        }
        None => log::warn!("notify: no app icon for the notification id"),
    }
    let key = HSTRING::from(format!(r"Software\Classes\AppUserModelId\{APP_USER_MODEL_ID}"));
    for (name, value) in [("DisplayName", "Northstar".to_string()), ("IconUri", icon.to_string_lossy().into_owned())] {
        let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: a NUL-terminated UTF-16 string, its length in bytes.
        let r = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, &key, &HSTRING::from(name), REG_SZ.0, Some(wide.as_ptr() as *const _), (wide.len() * 2) as u32) };
        if r.is_err() {
            log::warn!("notify: registry {name}: {r:?}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toast_content() {
        let t = Toast { title: "Hi <you> & co".into(), body: "line".into(), site: "example.com".into(), image: Some(std::env::temp_dir().join("a b.png")), tag: "t1".into(), silent: true, long: true };
        let x = xml(&t);
        assert!(x.starts_with(r#"<toast duration="long">"#));
        assert!(x.contains("<text>Hi &lt;you&gt; &amp; co</text><text>line</text>"));
        assert!(x.contains(r#"<text placement="attribution">example.com</text>"#));
        assert!(x.contains(r#"placement="appLogoOverride" src="file:///"#) && x.contains("a%20b.png"));
        assert!(x.contains(r#"<audio silent="true"/>"#));
        let plain = xml(&Toast { title: "T".into(), site: "s".into(), ..Default::default() });
        assert_eq!(plain, r#"<toast><visual><binding template="ToastGeneric"><text>T</text><text placement="attribution">s</text></binding></visual></toast>"#);
    }

    /// Windows takes the content (nothing is shown).
    #[test]
    fn windows_takes_the_content() {
        let t = Toast { title: "T & <b>".into(), body: "b".into(), site: "s".into(), image: Some(std::env::temp_dir().join("x.png")), tag: "t1".into(), silent: true, long: true };
        let doc = XmlDocument::new().unwrap();
        doc.LoadXml(&HSTRING::from(xml(&t))).unwrap();
        let toast = ToastNotification::CreateToastNotification(&doc).unwrap();
        toast.SetTag(&HSTRING::from(t.tag.as_str())).unwrap();
        toast.SetGroup(&HSTRING::from(GROUP)).unwrap();
    }
}
