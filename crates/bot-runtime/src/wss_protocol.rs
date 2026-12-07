//! Wire protocol helpers and typed JSON frames for outbound `paperwork-bot` WSS connections.

use crate::http_transport::{parse_server_url, validate_request_path};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const WS_CLOSE_TOKEN_REJECTED: u16 = 4001;
pub const WS_CLOSE_TERMINAL_REVOKED: u16 = 4003;
pub const WS_CLOSE_SESSION_SUPERSEDED: u16 = 4009;
pub const WSS_MAX_FRAME_BYTES: usize = 256 * 1024;

pub fn is_fatal_auth_close(code: u16) -> bool {
    matches!(
        code,
        WS_CLOSE_TOKEN_REJECTED | WS_CLOSE_TERMINAL_REVOKED | WS_CLOSE_SESSION_SUPERSEDED
    )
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
    let host_part = if parsed.host.contains(':') {
        format!("[{}]", parsed.host)
    } else {
        parsed.host
    };
    let authority = if parsed.port == default_port {
        host_part
    } else {
        format!("{host_part}:{}", parsed.port)
    };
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
}

impl EndpointWsHeartbeatFrame {
    pub fn new(detected_clis: Vec<Value>, pending_outbox_count: u64) -> Self {
        Self { kind: "heartbeat", detected_clis, pending_outbox_count }
    }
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
        ts: String,
    },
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
        assert_eq!(
            derive_ws_url("http://127.0.0.1:3100", "/api/endpoints/d1/ws").unwrap(),
            "ws://127.0.0.1:3100/api/endpoints/d1/ws"
        );
        assert!(derive_ws_url("http://paperwork.example.com", "/api/endpoints/d1/ws").is_err());
        assert!(derive_ws_url("https://paperwork.example.com", "/ws?token=abc").is_err());
        assert!(is_fatal_auth_close(4001) && is_fatal_auth_close(4003) && is_fatal_auth_close(4009));
        assert!(!is_fatal_auth_close(1000));
    }

    #[test]
    fn roundtrips_server_frames() {
        let cmd: ServerWsFrame = serde_json::from_str(
            r#"{"type":"terminal.command","commandId":"c1","terminalId":"t1","companyId":"co1","action":"exec"}"#,
        ).unwrap();
        assert!(matches!(cmd, ServerWsFrame::TerminalCommand { action, .. } if action == "exec"));

        let wake: ServerWsFrame = serde_json::from_str(
            r#"{"type":"endpoint.tasks_available","deviceId":"d1","taskId":"tk1"}"#,
        ).unwrap();
        assert!(matches!(wake, ServerWsFrame::EndpointTasksAvailable { task_id, .. } if task_id == "tk1"));
    }

    #[test]
    fn deserializes_endpoint_task_cancel_and_unknown_frames() {
        let cancel: ServerWsFrame = serde_json::from_str(
            r#"{"type":"endpoint.task_cancel","deviceId":"d1","taskId":"tk1","ts":"2026-01-01T00:00:00.000Z"}"#,
        ).unwrap();
        assert!(matches!(cancel, ServerWsFrame::EndpointTaskCancel { task_id, .. } if task_id == "tk1"));
        let unknown: ServerWsFrame = serde_json::from_str(r#"{"type":"endpoint.future","x":1}"#).unwrap();
        assert_eq!(unknown, ServerWsFrame::Unknown);
    }
}
