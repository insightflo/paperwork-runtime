//! Wire protocol helpers and typed JSON frames for outbound `paperwork-bot` WSS connections.
use crate::http_transport::{parse_server_url, validate_request_path};
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub const WS_CLOSE_TOKEN_REJECTED: u16 = 4001;
pub const WS_CLOSE_TERMINAL_REVOKED: u16 = 4003;
pub const WS_CLOSE_SESSION_SUPERSEDED: u16 = 4009;
pub const WSS_MAX_FRAME_BYTES: usize = 256 * 1024;
pub const PROTOCOL_SCHEMA_VERSION: &str = "paperwork.bot.ws.v1";
pub const PROTOCOL_SCHEMA_EPOCH: u32 = 1;
pub const PROTOCOL_SCHEMA_FINGERPRINT: &str = "7c4f2a91e8b30d56";
pub const MAX_LINK_ERROR_REPORT_BYTES: usize = 512;
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SchemaInfo {
    pub version: String,
    pub epoch: u32,
    pub fingerprint: String,
}
impl SchemaInfo {
    pub fn current() -> Self {
        Self {
            version: PROTOCOL_SCHEMA_VERSION.into(),
            epoch: PROTOCOL_SCHEMA_EPOCH,
            fingerprint: PROTOCOL_SCHEMA_FINGERPRINT.into(),
        }
    }
}
pub fn is_fatal_auth_close(code: u16) -> bool {
    matches!(code, WS_CLOSE_TOKEN_REJECTED | WS_CLOSE_TERMINAL_REVOKED | WS_CLOSE_SESSION_SUPERSEDED)
}
pub fn is_fatal_upgrade_status(status: u16) -> bool {
    matches!(status, 401 | 403)
}
fn validate_ws_segment(label: &str, segment: &str) -> Result<(), String> {
    let trimmed = segment.trim();
    if trimmed.is_empty()
        || trimmed != segment
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err(format!("invalid {label}: must be a single safe path segment"));
    }
    Ok(())
}
pub fn terminal_ws_path(terminal_id: &str) -> Result<String, String> {
    validate_ws_segment("terminal_id", terminal_id)?;
    Ok(format!("/api/enterprise-bots/terminals/{terminal_id}/ws"))
}
pub fn endpoint_ws_path(device_id: &str) -> Result<String, String> {
    validate_ws_segment("device_id", device_id)?;
    Ok(format!("/api/endpoints/{device_id}/ws"))
}
/// Derives a verified `wss://` (from `https://`) or loopback `ws://` (from `http://`) URL.
/// Rejects query parameters, fragments, userinfo, control chars, and non-loopback `ws://` without opt-in.
pub fn derive_ws_url(server_url: &str, ws_path: &str) -> Result<String, String> {
    let parsed = parse_server_url(server_url)?;
    validate_request_path(ws_path)?;
    if ws_path.contains('?') || ws_path.contains('#') {
        return Err("WebSocket path must not contain query parameters or fragments".into());
    }
    let ws_scheme = if parsed.is_https() { "wss" } else { "ws" };
    let default_port = if parsed.is_https() { 443 } else { 80 };
    let host_part = if parsed.host.contains(':') { format!("[{}]", parsed.host) } else { parsed.host };
    let authority = if parsed.port == default_port { host_part } else { format!("{host_part}:{}", parsed.port) };
    Ok(format!("{ws_scheme}://{authority}{}{ws_path}", parsed.base_path))
}
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
pub enum ClientWsFrame {
    #[serde(rename = "heartbeat")]
    Heartbeat { telemetry: Value },
    #[serde(rename = "command_ack")]
    CommandAck {
        #[serde(rename = "commandId")]
        command_id: String,
        ok: bool,
        #[serde(rename = "exitCode", skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}
#[derive(Debug, Clone, Serialize)]
pub struct EndpointWsHeartbeatFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "detectedClis")]
    pub detected_clis: Vec<Value>,
    #[serde(rename = "pendingOutboxCount")]
    pub pending_outbox_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<SchemaInfo>,
}
impl EndpointWsHeartbeatFrame {
    pub fn new(detected_clis: Vec<Value>, pending_outbox_count: u64) -> Self {
        Self { kind: "heartbeat", detected_clis, pending_outbox_count, schema: None }
    }
    pub fn with_schema(mut self, schema: SchemaInfo) -> Self {
        self.schema = Some(schema);
        self
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EndpointLinkErrorReportFrame {
    #[serde(rename = "type")]
    pub kind: String,
    pub code: String,
    pub category: String,
    pub summary: String,
}
impl EndpointLinkErrorReportFrame {
    pub fn new_sanitized(code: &str, category: &str, summary: &str) -> Self {
        let mut frame = Self {
            kind: "link.error_report".into(),
            code: sanitize_tag(code, "link_error", 48),
            category: sanitize_tag(category, "transport", 32),
            summary: sanitize_error_summary(summary),
        };
        while frame_json_len(&frame) > MAX_LINK_ERROR_REPORT_BYTES && !frame.summary.is_empty() {
            let cut = frame.summary.char_indices().next_back().map(|(i, _)| i).unwrap_or(0);
            frame.summary.truncate(cut);
        }
        frame
    }
}
fn sanitize_tag(input: &str, fallback: &str, max_chars: usize) -> String {
    let out: String = input.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(max_chars)
        .collect();
    if out.is_empty() { fallback.into() } else { out }
}
fn scrubbed_token(token: &str) -> bool {
    if token.starts_with('/') && token.len() > 1 { return true; }
    let bytes = token.as_bytes();
    if bytes.len() >= 4 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/') { return true; }
    token.find('@').is_some_and(|at| token.get(at + 1..).is_some_and(|after| after.contains('.')))
}
fn sanitize_error_summary(summary: &str) -> String {
    let redacted = crate::token::redact_secrets(summary);
    let flattened: String = redacted.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let out = flattened.split_whitespace()
        .map(|token| if scrubbed_token(token) { "[redacted]" } else { token })
        .collect::<Vec<_>>()
        .join(" ");
    if out.is_empty() { "redacted".into() } else { out.chars().take(1024).collect() }
}
fn frame_json_len(frame: &EndpointLinkErrorReportFrame) -> usize {
    serde_json::to_string(frame).map(|s| s.len()).unwrap_or(usize::MAX)
}
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "type")]
pub enum ServerWsFrame {
    #[serde(rename = "heartbeat.ack")]
    HeartbeatAck {
        #[serde(rename = "terminalId", default)]
        terminal_id: Option<String>,
        #[serde(rename = "deviceId", default)]
        device_id: Option<String>,
        #[serde(default)]
        ts: Option<String>,
        #[serde(default)]
        ok: bool,
        #[serde(default)]
        schema: Option<SchemaInfo>,
        #[serde(rename = "schemaMismatch", default)]
        schema_mismatch: bool,
    },
    #[serde(rename = "terminal.command")]
    TerminalCommand {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "terminalId")]
        terminal_id: String,
        #[serde(rename = "companyId")]
        company_id: String,
        action: String,
        #[serde(default)]
        ts: Option<String>,
    },
    #[serde(rename = "terminal.revoked")]
    TerminalRevoked {
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "endpoint.tasks_available")]
    EndpointTasksAvailable {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(default)]
        ts: Option<String>,
    },
    #[serde(rename = "endpoint.task_cancel")]
    EndpointTaskCancel {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(default)] ts: Option<String>,
    },
    #[serde(rename = "link.error_report.ack")]
    LinkErrorReportAck { ok: bool, #[serde(default)] ts: Option<String> },
    #[serde(rename = "error")]
    Error { code: String },
    #[serde(other)]
    Unknown,
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn derives_wss_and_loopback_ws_and_rejects_query_tokens() {
        assert_eq!(
            derive_ws_url("https://paperwork.example.com", "/api/enterprise-bots/terminals/t1/ws").unwrap(),
            "wss://paperwork.example.com/api/enterprise-bots/terminals/t1/ws"
        );
        assert_eq!(derive_ws_url("http://127.0.0.1:3100", "/api/endpoints/d1/ws").unwrap(), "ws://127.0.0.1:3100/api/endpoints/d1/ws");
        assert!(derive_ws_url("http://paperwork.example.com", "/api/endpoints/d1/ws").is_err());
        assert!(derive_ws_url("https://paperwork.example.com", "/ws?token=abc").is_err());
        assert!(is_fatal_auth_close(4001) && is_fatal_auth_close(4003) && is_fatal_auth_close(4009));
        assert!(!is_fatal_auth_close(1000));
    }
    #[test]
    fn heartbeat_schema_is_omitted_by_default_and_included_when_negotiated() {
        let plain = serde_json::to_string(&EndpointWsHeartbeatFrame::new(vec![], 0)).unwrap();
        assert!(!plain.contains("\"schema\""));
        let with = serde_json::to_value(EndpointWsHeartbeatFrame::new(vec![], 0).with_schema(SchemaInfo::current())).unwrap();
        assert_eq!(with["schema"]["version"], PROTOCOL_SCHEMA_VERSION);
        assert_eq!(with["schema"]["epoch"], PROTOCOL_SCHEMA_EPOCH);
        assert_eq!(with["schema"]["fingerprint"], PROTOCOL_SCHEMA_FINGERPRINT);
    }

    #[test]
    fn heartbeat_ack_schema_fields_are_optional_and_link_ack_decodes() {
        let plain: ServerWsFrame = serde_json::from_str(r#"{"type":"heartbeat.ack","deviceId":"d1","ok":true}"#).unwrap();
        assert!(matches!(plain, ServerWsFrame::HeartbeatAck { schema: None, schema_mismatch: false, .. }));
        let schema = r#"{"version":"paperwork.bot.ws.v1","epoch":1,"fingerprint":"7c4f2a91e8b30d56"}"#;
        let raw = format!(r#"{{"type":"heartbeat.ack","deviceId":"d1","ok":true,"schema":{schema},"schemaMismatch":true}}"#);
        let with: ServerWsFrame = serde_json::from_str(&raw).unwrap();
        assert!(matches!(with, ServerWsFrame::HeartbeatAck { schema: Some(_), schema_mismatch: true, .. }));
        let ack: ServerWsFrame = serde_json::from_str(r#"{"type":"link.error_report.ack","ok":true,"ts":"2026-01-01T00:00:00.000Z"}"#).unwrap();
        assert!(matches!(ack, ServerWsFrame::LinkErrorReportAck { ok: true, ts: Some(_) }));
    }

    #[test]
    fn error_report_strips_secrets_emails_paths_and_controls_within_json_budget() {
        let raw = "Bearer abc.def.ghi pcp_bot_secret999\nuser@example.com /Users/alice/secret C:\\Users\\alice\\secret\r\nquote \" slash \\ 한국어";
        let frame = EndpointLinkErrorReportFrame::new_sanitized("bad code!", "transport!", raw);
        assert_eq!(frame.code, "badcode");
        assert_eq!(frame.category, "transport");
        assert!(!frame.summary.contains("abc.def") && !frame.summary.contains("secret999"));
        assert!(!frame.summary.contains("user@example.com") && !frame.summary.contains("/Users/alice"));
        assert!(!frame.summary.contains("C:\\Users") && !frame.summary.chars().any(char::is_control));
        assert!(frame.summary.contains("[redacted]") && frame.summary.contains("한국어"));
        assert!(serde_json::to_string(&frame).unwrap().len() <= MAX_LINK_ERROR_REPORT_BYTES);
    }

    #[test]
    fn error_report_exact_json_limit_handles_utf8_and_escaped_characters() {
        let long = format!("{}\"\\{}", "한국어".repeat(180), "x".repeat(200));
        let frame = EndpointLinkErrorReportFrame::new_sanitized("schema_mismatch", "protocol", &long);
        let json = serde_json::to_string(&frame).unwrap();
        assert!(json.len() <= MAX_LINK_ERROR_REPORT_BYTES, "len {}", json.len());
        let decoded: EndpointLinkErrorReportFrame = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, frame);
        assert!(frame.summary.is_char_boundary(frame.summary.len()));
    }

    #[test]
    fn roundtrips_server_frames() {
        let cmd: ServerWsFrame = serde_json::from_str(
            r#"{"type":"terminal.command","commandId":"c1","terminalId":"t1","companyId":"co1","action":"exec"}"#,
        ).unwrap();
        assert!(matches!(cmd, ServerWsFrame::TerminalCommand { action, .. } if action == "exec"));
        let wake: ServerWsFrame = serde_json::from_str(r#"{"type":"endpoint.tasks_available","deviceId":"d1","taskId":"tk1"}"#).unwrap();
        assert!(matches!(wake, ServerWsFrame::EndpointTasksAvailable { task_id, .. } if task_id == "tk1"));
    }

    #[test]
    fn deserializes_endpoint_task_cancel_and_unknown_frames() {
        let cancel: ServerWsFrame = serde_json::from_str(
            r#"{"type":"endpoint.task_cancel","deviceId":"d1","taskId":"tk1","ts":"2026-01-01T00:00:00.000Z"}"#,
        ).unwrap();
        assert!(matches!(cancel, ServerWsFrame::EndpointTaskCancel { task_id, ts: Some(_), .. } if task_id == "tk1"));
        for raw in [r#"{"type":"endpoint.task_cancel","deviceId":"d1","taskId":"tk1"}"#, r#"{"type":"endpoint.task_cancel","deviceId":"d1","taskId":"tk1","ts":null}"#] { assert!(matches!(serde_json::from_str::<ServerWsFrame>(raw).unwrap(),
            ServerWsFrame::EndpointTaskCancel { task_id, ts: None, .. } if task_id == "tk1")); }
        let unknown: ServerWsFrame = serde_json::from_str(r#"{"type":"endpoint.future","x":1}"#).unwrap();
        assert_eq!(unknown, ServerWsFrame::Unknown);
    }
}
