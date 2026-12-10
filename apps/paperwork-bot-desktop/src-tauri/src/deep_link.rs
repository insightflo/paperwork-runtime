use paperwork_bot_runtime::endpoint_pairing::normalize_pairing_code;
use paperwork_bot_runtime::endpoint_setup::parse_and_expand_folder_grant;
use paperwork_bot_runtime::service_install::validate_server_url;
use serde::Serialize;
use std::collections::HashMap;

pub const PAIR_CONFIRMATION_TTL_MS: u64 = 300_000;
const MAX_DEEP_LINK_LEN: usize = 4096;
const MAX_ENDPOINT_NAME_CHARS: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPairDeepLink {
    pub server: String,
    pub code: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairConfirmation {
    pub confirmation_id: String,
    pub server: String,
    pub code: String,
    pub name: Option<String>,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmedPairRequest {
    pub confirmation_id: String,
    pub server: String,
    pub code: String,
    pub name: Option<String>,
    pub folders: Vec<String>,
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return Err("deep link contains an incomplete percent escape".into());
                }
                let high = hex_value(bytes[index + 1]).ok_or_else(|| "deep link contains an invalid percent escape".to_string())?;
                let low = hex_value(bytes[index + 2]).ok_or_else(|| "deep link contains an invalid percent escape".to_string())?;
                out.push((high << 4) | low);
                index += 3;
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| "deep link query is not valid UTF-8".to_string())
}

fn secret_like_key(key: &str) -> bool {
    matches!(
        key,
        "token" | "secret" | "password" | "passwd" | "api_key" | "apikey" | "api-key"
            | "access_token" | "refresh_token" | "device_token" | "client_secret" | "private_key"
            | "authorization" | "auth" | "bearer" | "credential" | "credentials" | "session" | "cookie"
    )
}

fn validate_endpoint_name(raw: &str) -> Result<String, String> {
    if raw.trim().is_empty() {
        return Err("endpoint name must not be empty".into());
    }
    if raw.chars().count() > MAX_ENDPOINT_NAME_CHARS {
        return Err("endpoint name must be at most 64 characters".into());
    }
    if raw.chars().any(char::is_control) {
        return Err("endpoint name must not contain control characters".into());
    }
    Ok(raw.to_string())
}

pub fn parse_pair_deep_link(raw_url: &str) -> Result<ParsedPairDeepLink, String> {
    if raw_url.is_empty() || raw_url.len() > MAX_DEEP_LINK_LEN {
        return Err("deep link is empty or too long".into());
    }
    if raw_url.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return Err("deep link must not contain whitespace or control characters".into());
    }
    if raw_url.contains('#') {
        return Err("deep link fragments are not allowed".into());
    }
    let (scheme, rest) = raw_url.split_once("://").ok_or_else(|| "deep link must use paperwork-bot://pair".to_string())?;
    if !scheme.eq_ignore_ascii_case("paperwork-bot") {
        return Err("deep link scheme must be paperwork-bot".into());
    }
    let (target, query) = rest.split_once('?').ok_or_else(|| "deep link is missing its query".to_string())?;
    let slash = target.find('/').unwrap_or(target.len());
    let host = &target[..slash];
    let path = &target[slash..];
    if host != "pair" || (!path.is_empty() && path != "/") {
        return Err("deep link target must be exactly paperwork-bot://pair".into());
    }

    let mut server = None;
    let mut code = None;
    let mut name = None;
    for pair in query.split('&') {
        let (raw_key, raw_value) = pair.split_once('=').ok_or_else(|| "deep link query parameters must be key=value pairs".to_string())?;
        if raw_key.is_empty() {
            return Err("deep link query parameter names must not be empty".into());
        }
        let key = percent_decode(raw_key)?;
        let lowered = key.to_ascii_lowercase();
        if secret_like_key(&lowered) {
            return Err(format!("secret-like query parameter {key:?} is forbidden"));
        }
        let value = percent_decode(raw_value)?;
        let slot = match key.as_str() {
            "server" => &mut server,
            "code" => &mut code,
            "name" => &mut name,
            _ => return Err(format!("unknown deep link query parameter {key:?}")),
        };
        if slot.is_some() {
            return Err(format!("duplicate deep link query parameter {key:?}"));
        }
        *slot = Some(value);
    }

    let server = validate_server_url(&server.ok_or_else(|| "deep link is missing server".to_string())?)?;
    let code = normalize_pairing_code(&code.ok_or_else(|| "deep link is missing code".to_string())?)?;
    let name = name.map(|value| validate_endpoint_name(&value)).transpose()?;
    Ok(ParsedPairDeepLink { server, code, name })
}

#[derive(Debug, Default)]
pub struct PairingSessionGate {
    pending: HashMap<String, PendingPairConfirmation>,
    next_id: u64,
}

impl PairingSessionGate {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stage_deep_link(&mut self, raw_url: &str, now_ms: u64) -> Result<PendingPairConfirmation, String> {
        let parsed = parse_pair_deep_link(raw_url)?;
        self.pending.retain(|_, item| item.expires_at_ms > now_ms);
        let confirmation_id = format!("pair-{now_ms}-{}", self.next_id);
        self.next_id = self.next_id.wrapping_add(1);
        let pending = PendingPairConfirmation {
            confirmation_id: confirmation_id.clone(),
            server: parsed.server,
            code: parsed.code,
            name: parsed.name,
            expires_at_ms: now_ms.saturating_add(PAIR_CONFIRMATION_TTL_MS),
        };
        self.pending.insert(confirmation_id, pending.clone());
        Ok(pending)
    }

    pub fn confirm(&mut self, confirmation_id: &str, raw_folders: Vec<String>, now_ms: u64) -> Result<ConfirmedPairRequest, String> {
        let pending = self
            .pending
            .get(confirmation_id)
            .cloned()
            .ok_or_else(|| "unknown or already consumed pairing confirmation".to_string())?;
        if now_ms >= pending.expires_at_ms {
            self.pending.remove(confirmation_id);
            return Err("pairing confirmation expired".into());
        }
        let folders = raw_folders
            .iter()
            .map(|raw| parse_and_expand_folder_grant(raw))
            .collect::<Result<Vec<_>, _>>()?;
        self.pending.remove(confirmation_id);
        Ok(ConfirmedPairRequest {
            confirmation_id: pending.confirmation_id,
            server: pending.server,
            code: pending.code,
            name: pending.name,
            folders,
        })
    }

    pub fn cancel(&mut self, confirmation_id: &str) -> bool {
        self.pending.remove(confirmation_id).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_url() -> &'static str {
        "paperwork-bot://pair?server=https%3A%2F%2Fpaperwork.example.com&code=ab%20cd-ef&name=My%20Mac"
    }

    #[test]
    fn parses_valid_deep_link_and_normalizes_code() {
        let parsed = parse_pair_deep_link(valid_url()).unwrap();
        assert_eq!(parsed.server, "https://paperwork.example.com");
        assert_eq!(parsed.code, "ABCDEF");
        assert_eq!(parsed.name.as_deref(), Some("My Mac"));
    }

    #[test]
    fn accepts_case_insensitive_scheme_but_exact_pair_host() {
        assert!(parse_pair_deep_link(&valid_url().replacen("paperwork", "PaPeRwOrK", 1)).is_ok());
        assert!(parse_pair_deep_link(&valid_url().replacen("//pair", "//PAIR", 1)).is_err());
    }

    #[test]
    fn rejects_non_local_http_server() {
        let raw = "paperwork-bot://pair?server=http%3A%2F%2Fexample.com&code=ABCDEF";
        assert!(parse_pair_deep_link(raw).unwrap_err().contains("https://"));
    }

    #[test]
    fn allows_loopback_http_server_for_local_development() {
        let raw = "paperwork-bot://pair?server=http%3A%2F%2Flocalhost%3A3100&code=ABCDEF";
        assert_eq!(parse_pair_deep_link(raw).unwrap().server, "http://localhost:3100");
    }

    #[test]
    fn rejects_secret_like_query_parameters() {
        for key in ["token", "secret", "password", "api_key"] {
            let raw = format!("paperwork-bot://pair?server=https%3A%2F%2Fexample.com&code=ABCDEF&{key}=x");
            assert!(parse_pair_deep_link(&raw).unwrap_err().contains("forbidden"), "{key}");
        }
    }

    #[test]
    fn rejects_unknown_query_parameters_and_fragments() {
        let unknown = "paperwork-bot://pair?server=https%3A%2F%2Fexample.com&code=ABCDEF&next=1";
        assert!(parse_pair_deep_link(unknown).unwrap_err().contains("unknown"));
        assert!(parse_pair_deep_link(&format!("{}#frag", valid_url())).is_err());
    }

    #[test]
    fn expired_confirmation_is_rejected_and_removed() {
        let mut gate = PairingSessionGate::new();
        let pending = gate.stage_deep_link(valid_url(), 1_000).unwrap();
        assert!(gate.confirm(&pending.confirmation_id, vec!["/tmp:ro".into()], 301_000).is_err());
        assert!(!gate.cancel(&pending.confirmation_id));
    }

    #[test]
    fn confirmation_rejects_folder_traversal() {
        let mut gate = PairingSessionGate::new();
        let pending = gate.stage_deep_link(valid_url(), 10).unwrap();
        let error = gate.confirm(&pending.confirmation_id, vec!["/tmp/../x:ro".into()], 20).unwrap_err();
        assert!(error.contains("traversal"));
    }

    #[test]
    fn cancel_and_successful_confirm_are_one_time() {
        let mut gate = PairingSessionGate::new();
        let cancelled = gate.stage_deep_link(valid_url(), 10).unwrap();
        assert!(gate.cancel(&cancelled.confirmation_id));
        assert!(!gate.cancel(&cancelled.confirmation_id));

        let pending = gate.stage_deep_link(valid_url(), 20).unwrap();
        let confirmed = gate.confirm(&pending.confirmation_id, vec!["/tmp:ro".into()], 30).unwrap();
        assert_eq!(confirmed.folders, vec!["/tmp:ro"]);
        assert!(gate.confirm(&pending.confirmation_id, vec!["/tmp:ro".into()], 40).is_err());
    }
}
