//! Every web request a page makes passes through ns-shield here
//! (features/ad-blocker.js + features/privacy.js over session.webRequest).
//!
//! The engine calls [`filter`] on its IO thread for each web request; the
//! shield decides whether it goes through, is blocked or redirected, or has
//! its headers edited.

use std::sync::Arc;

use ns_engine::{NetDecision, NetRequest, RequestFilter, Resource};
use ns_shield::{Decision, RequestInfo, ResourceType, Shield};

/// Request headers the shield reads.
pub const READ_HEADERS: &[&str] = &["Referer", "Cookie", "Accept-Language", "Sec-CH-UA", "Sec-CH-UA-Full-Version-List", "Sec-CH-UA-Platform"];

fn resource(r: Resource) -> ResourceType {
    match r {
        Resource::MainFrame => ResourceType::MainFrame,
        Resource::SubFrame => ResourceType::SubFrame,
        Resource::Stylesheet => ResourceType::Stylesheet,
        Resource::Script => ResourceType::Script,
        Resource::Image => ResourceType::Image,
        Resource::Font => ResourceType::Font,
        Resource::Media => ResourceType::Media,
        Resource::Xhr => ResourceType::Xhr,
        Resource::Ping => ResourceType::Ping,
        Resource::CspReport => ResourceType::CspReport,
        Resource::Other => ResourceType::Other,
    }
}

/// The shield as the engine's request filter.
pub fn filter(shield: Arc<Shield>) -> RequestFilter {
    Arc::new(move |req: &NetRequest| decide(&shield, req))
}

fn decide(shield: &Shield, req: &NetRequest) -> NetDecision {
    let mut info = RequestInfo::new(req.url.clone(), resource(req.resource)).with_method(req.method.clone());
    if let Some(t) = &req.top {
        info = info.with_top_level(t.clone());
    }
    for (name, value) in &req.headers {
        info = info.with_header(name.as_str(), value.clone());
    }
    match shield.on_request(&info) {
        Decision::Allow => NetDecision::Allow,
        Decision::Block => {
            log::debug!("netfilter: blocked {}", req.url);
            NetDecision::Block
        }
        Decision::Redirect(to) => NetDecision::Redirect(to),
        Decision::ModifyHeaders(edits) => NetDecision::Headers(edits),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_engine_resource_has_a_shield_type() {
        assert_eq!(resource(Resource::MainFrame), ResourceType::MainFrame);
        assert_eq!(resource(Resource::Xhr).filter_type(), "xhr");
        assert_eq!(resource(Resource::Other).filter_type(), "other");
    }
}
