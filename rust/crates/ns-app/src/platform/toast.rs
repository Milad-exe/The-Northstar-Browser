//! Windows toasts (WinRT `ToastNotificationManager`): show one from its XML
//! under an app id, hear what becomes of it, take it back.

use windows::{
    core::{IInspectable, HSTRING},
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{ToastDismissalReason, ToastDismissedEventArgs, ToastFailedEventArgs, ToastNotification, ToastNotificationManager, ToastNotifier},
};

/// A toast on screen (or in the notification centre).
pub struct Shown {
    notifier: ToastNotifier,
    toast: ToastNotification,
}

/// What became of a toast.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Outcome {
    /// Clicked.
    Activated,
    /// Hidden by the app.
    HiddenByApp,
    TimedOut,
    /// Dismissed by the user.
    Dismissed,
    /// Windows could not show it.
    Failed,
}

fn build(xml: &str, tag: &str, group: &str) -> windows::core::Result<ToastNotification> {
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(xml))?;
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    toast.SetTag(&HSTRING::from(tag))?;
    toast.SetGroup(&HSTRING::from(group))?;
    Ok(toast)
}

/// Show the toast `xml` (tagged `tag` in `group`) under app id `app_id`;
/// `on` hears what becomes of it, on a thread of the system's.
pub fn show(xml: &str, tag: &str, group: &str, app_id: &str, on: impl Fn(Outcome) + Clone + Send + 'static) -> Result<Shown, String> {
    let shown = || -> windows::core::Result<Shown> {
        let toast = build(xml, tag, group)?;
        let f = on.clone();
        toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, _| {
            f(Outcome::Activated);
            Ok(())
        }))?;
        let f = on.clone();
        toast.Dismissed(&TypedEventHandler::<ToastNotification, ToastDismissedEventArgs>::new(move |_, args| {
            f(match args.as_ref().and_then(|a| a.Reason().ok()) {
                Some(ToastDismissalReason::ApplicationHidden) => Outcome::HiddenByApp,
                Some(ToastDismissalReason::TimedOut) => Outcome::TimedOut,
                _ => Outcome::Dismissed,
            });
            Ok(())
        }))?;
        let f = on.clone();
        toast.Failed(&TypedEventHandler::<ToastNotification, ToastFailedEventArgs>::new(move |_, args| {
            let code = args.as_ref().and_then(|a| a.ErrorCode().ok());
            log::warn!("notify: the toast failed: {code:?}");
            f(Outcome::Failed);
            Ok(())
        }))?;
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?;
        notifier.Show(&toast)?;
        Ok(Shown { notifier, toast })
    };
    shown().map_err(|e| e.to_string())
}

/// Take a toast off the screen and out of the notification centre.
pub fn hide(s: &Shown) {
    if let Err(e) = s.notifier.Hide(&s.toast) {
        // Already gone (clicked, or cleared from the notification centre).
        log::debug!("notify: hide: {e}");
    }
}

/// Whether Windows takes `xml` as a toast (nothing is shown).
#[cfg(test)]
pub fn accepts(xml: &str, tag: &str, group: &str) -> Result<(), String> {
    build(xml, tag, group).map(|_| ()).map_err(|e| e.to_string())
}
