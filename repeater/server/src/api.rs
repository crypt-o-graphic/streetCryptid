//! Control-API request shapes + **pure validation**. The HTTP transport (axum) lives in
//! [`crate::node`] behind the `live` feature; everything here is deserialize + validate logic so
//! it is unit-testable without a server. The grant model is opt-in: presenting a read-ticket IS
//! the grant, so there is no separate auth step to replicate a namespace.

use serde::Deserialize;

use crate::subscriptions::NamespaceId;

/// Upper bound on an iroh-docs read-ticket string (base32; real ones are a few hundred chars).
pub const MAX_TICKET_LEN: usize = 4096;
/// Minimum plausible ticket length; anything shorter is obviously junk.
pub const MIN_TICKET_LEN: usize = 16;

/// `POST /v1/namespaces` body: a read ticket, and nothing that identifies a device.
///
/// Old app versions also sent `push_token` and `platform`. They are still accepted, so those
/// phones keep registering, and their values are skipped by the parser without being kept.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegisterRequest {
    pub read_ticket: String,
    #[serde(default, rename = "push_token")]
    _push_token: serde::de::IgnoredAny,
    #[serde(default, rename = "platform")]
    _platform: serde::de::IgnoredAny,
}

/// A validated registration ready for the node to act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidRegister {
    pub read_ticket: String,
}

/// Validation failures, each mapping to a `400 Bad Request`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ApiError {
    #[error("read ticket missing or malformed")]
    BadTicket,
    #[error("namespace id must be 64 lowercase hex characters")]
    BadNamespace,
}

/// Validate a registration. The authoritative ticket parse happens later in the node when the
/// ticket is actually imported (`DocTicket::from_str`); here we only reject obvious junk so the
/// server never even attempts to import garbage.
pub fn validate_register(req: &RegisterRequest) -> Result<ValidRegister, ApiError> {
    let ticket = req.read_ticket.trim();
    if !looks_like_ticket(ticket) {
        return Err(ApiError::BadTicket);
    }

    Ok(ValidRegister {
        read_ticket: ticket.to_string(),
    })
}

/// Light structural guard on a ticket string: bounded length, base32-ish (ASCII alphanumeric).
fn looks_like_ticket(s: &str) -> bool {
    (MIN_TICKET_LEN..=MAX_TICKET_LEN).contains(&s.len())
        && s.chars().all(|c| c.is_ascii_alphanumeric())
}

/// Parse a `{namespaceId}` path segment (from `/v1/namespaces/{id}/content/{hash}`) into raw
/// bytes. Requires exactly 64 lowercase hex chars, matching how `docs.rs` encodes namespaces.
pub fn parse_namespace_hex(s: &str) -> Result<NamespaceId, ApiError> {
    if s.len() != 64 {
        return Err(ApiError::BadNamespace);
    }
    let bytes = s.as_bytes();
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = lower_hex_val(bytes[2 * i]).ok_or(ApiError::BadNamespace)?;
        let lo = lower_hex_val(bytes[2 * i + 1]).ok_or(ApiError::BadNamespace)?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

/// Hex value of a single byte, rejecting uppercase (we canonicalize on lowercase hex).
fn lower_hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(ticket: &str) -> RegisterRequest {
        serde_json::from_value(serde_json::json!({ "read_ticket": ticket })).unwrap()
    }

    const OK_TICKET: &str = "docaaaabbbbccccdddd1234"; // alnum, > MIN_TICKET_LEN

    #[test]
    fn a_ticket_registers() {
        let v = validate_register(&req(&format!("  {OK_TICKET}  "))).unwrap();
        assert_eq!(v.read_ticket, OK_TICKET);
    }

    #[test]
    fn an_old_apps_push_token_is_accepted_and_not_kept() {
        let body = format!(
            r#"{{"read_ticket":"{OK_TICKET}","push_token":"secret-token","platform":"apns"}}"#
        );
        let req: RegisterRequest = serde_json::from_str(&body).unwrap();
        assert!(!format!("{req:?}").contains("secret-token"));
        assert!(validate_register(&req).is_ok());
    }

    #[test]
    fn any_other_field_is_refused() {
        let body = format!(r#"{{"read_ticket":"{OK_TICKET}","device":"x"}}"#);
        assert!(serde_json::from_str::<RegisterRequest>(&body).is_err());
    }

    #[test]
    fn rejects_junk_ticket() {
        assert_eq!(validate_register(&req("short")), Err(ApiError::BadTicket));
        assert_eq!(
            validate_register(&req("has spaces and!!!")),
            Err(ApiError::BadTicket)
        );
        assert_eq!(validate_register(&req("")), Err(ApiError::BadTicket));
    }

    #[test]
    fn namespace_hex_round_trips() {
        let ns = [0xabu8; 32];
        let hex: String = ns.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(parse_namespace_hex(&hex).unwrap(), ns);
    }

    #[test]
    fn namespace_hex_rejects_bad_input() {
        assert_eq!(
            parse_namespace_hex("abc").unwrap_err(),
            ApiError::BadNamespace
        );
        let upper = "A".repeat(64);
        assert_eq!(
            parse_namespace_hex(&upper).unwrap_err(),
            ApiError::BadNamespace
        );
        let non_hex = "g".repeat(64);
        assert_eq!(
            parse_namespace_hex(&non_hex).unwrap_err(),
            ApiError::BadNamespace
        );
    }
}
