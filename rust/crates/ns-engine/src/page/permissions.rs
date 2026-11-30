//! Permission requests (camera, microphone, notifications, …) and the
//! site decisions every profile's context is given.

use super::*;

enum Perm {
    Media(MediaAccessCallback, u32),
    Prompt(PermissionPromptCallback),
}

fn media_kinds(bits: u32) -> Vec<&'static str> {
    let mut v = Vec::new();
    if bits & 1 != 0 {
        v.push("microphone");
    }
    if bits & 2 != 0 {
        v.push("camera");
    }
    if bits & 12 != 0 {
        v.push("screen");
    }
    v
}

fn prompt_kinds(bits: u32) -> Vec<&'static str> {
    const NAMES: &[(u32, &str)] = &[
        (4, "camera"),
        (2, "camera"),
        (4096, "microphone"),
        (256, "location"),
        (32768, "notifications"),
        (16, "clipboard-read"),
        (16384, "automatic-downloads"),
        (128, "local-fonts"),
        (8192, "midi"),
        (8388608, "window-management"),
        (16777216, "file-system"),
        (268435456, "sensors"),
        (131072, "pointer-lock"),
        (65536, "keyboard-lock"),
        (1048576, "storage-access"),
        (32, "storage-access"),
        (262144, "protected-media"),
        (2048, "idle-detection"),
    ];
    let mut v: Vec<&'static str> = Vec::new();
    for (bit, name) in NAMES {
        if bits & bit != 0 && !v.contains(name) {
            v.push(name);
        }
    }
    if v.is_empty() && bits != 0 {
        v.push("other");
    }
    v
}

thread_local! {
    static PERMS: RefCell<HashMap<u64, Perm>> = RefCell::new(HashMap::new());
    /// Site decisions the shell has made: (origin, kind) → allowed. Each
    /// profile's context gets them as it initializes.
    static DECIDED: RefCell<HashMap<(String, &'static str), bool>> = RefCell::new(HashMap::new());
}

/// The engine's own setting for a managed permission kind.
fn setting_type(kind: &str) -> Option<(&'static str, ContentSettingTypes)> {
    Some(match kind {
        "notifications" => ("notifications", ContentSettingTypes::NOTIFICATIONS),
        "location" => ("location", ContentSettingTypes::GEOLOCATION),
        "camera" => ("camera", ContentSettingTypes::MEDIASTREAM_CAMERA),
        "microphone" => ("microphone", ContentSettingTypes::MEDIASTREAM_MIC),
        _ => return None,
    })
}

fn put_setting(ctx: &RequestContext, origin: &str, t: ContentSettingTypes, allow: Option<bool>) {
    let url = CefString::from(format!("{}/", origin.trim_end_matches('/')).as_str());
    let value = match allow {
        Some(true) => ContentSettingValues::ALLOW,
        Some(false) => ContentSettingValues::BLOCK,
        None => ContentSettingValues::DEFAULT,
    };
    ctx.set_content_setting(Some(&url), Some(&url), t, value);
}

/// Chromium remembers every permission it was told to grant or deny, so a
/// site it remembers never asks again and the shell's record would stop
/// being the truth. Set `origin`'s `kind` (notifications, location, camera,
/// microphone) to the shell's decision in every profile — or, with `None`,
/// back to asking. `private`: in the private contexts instead (never
/// remembered for contexts made later).
pub fn set_site_permission(origin: &str, kind: &str, allow: Option<bool>, private: bool) {
    let Some((name, t)) = setting_type(kind) else {
        log::warn!("engine: no site setting for permission {kind}");
        return;
    };
    if !private {
        DECIDED.with(|d| match allow {
            Some(a) => d.borrow_mut().insert((origin.to_string(), name), a),
            None => d.borrow_mut().remove(&(origin.to_string(), name)),
        });
        if let Some(g) = request_context_get_global_context() {
            put_setting(&g, origin, t, allow);
        }
    }
    crate::views::each_context_private(|c, p| {
        if p == private {
            put_setting(c, origin, t, allow);
        }
    });
}

/// A profile's context is ready: the decisions made so far apply to it.
pub(crate) fn apply_site_permissions(ctx: &RequestContext) {
    let all: Vec<((String, &'static str), bool)> = DECIDED.with(|d| d.borrow().iter().map(|(k, v)| (k.clone(), *v)).collect());
    for ((origin, kind), allow) in all {
        if let Some((_, t)) = setting_type(kind) {
            put_setting(ctx, &origin, t, Some(allow));
        }
    }
}

/// Answer permission request `id`. False when it was already answered.
pub fn permission_answer(id: u64, allow: bool) -> bool {
    let Some(p) = PERMS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    match p {
        Perm::Media(cb, bits) => {
            if allow {
                cb.cont(bits)
            } else {
                cb.cancel()
            }
        }
        Perm::Prompt(cb) => {
            let r = if allow { sys::cef_permission_request_result_t::CEF_PERMISSION_RESULT_ACCEPT } else { sys::cef_permission_request_result_t::CEF_PERMISSION_RESULT_DENY };
            cb.cont(PermissionRequestResult::from(r));
        }
    }
    true
}

wrap_permission_handler! {
    pub(crate) struct Permissions {}

    impl PermissionHandler {
        fn on_request_media_access_permission(&self, browser: Option<&mut Browser>, _frame: Option<&mut cef::Frame>, origin: Option<&CefString>, requested: u32, callback: Option<&mut MediaAccessCallback>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            let id = next_id();
            PERMS.with(|m| m.borrow_mut().insert(id, Perm::Media(cb.clone(), requested)));
            crate::emit(Event::Permission { view, id, origin: origin.map(CefString::to_string).unwrap_or_default(), kinds: media_kinds(requested) });
            1
        }

        fn on_show_permission_prompt(&self, browser: Option<&mut Browser>, _prompt_id: u64, origin: Option<&CefString>, requested: u32, callback: Option<&mut PermissionPromptCallback>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            let id = next_id();
            PERMS.with(|m| m.borrow_mut().insert(id, Perm::Prompt(cb.clone())));
            crate::emit(Event::Permission { view, id, origin: origin.map(CefString::to_string).unwrap_or_default(), kinds: prompt_kinds(requested) });
            1
        }
    }
}
