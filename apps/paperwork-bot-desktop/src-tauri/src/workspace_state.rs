use paperwork_bot_runtime::{endpoint_setup::default_config_path, line_redactor::redact_text_fingerprinted, token::redact_secrets};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, path::Path};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderGrantSummary { pub path: String, pub mode: String }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConnectedWorkspaceState {
    pub connected: bool,
    pub server_url: Option<String>,
    pub bot_name: Option<String>,
    pub folder_grants: Vec<FolderGrantSummary>,
    pub last_heartbeat_at: Option<String>,
}

impl ConnectedWorkspaceState {
    pub fn disconnected() -> Self {
        Self { connected: false, server_url: None, bot_name: None, folder_grants: Vec::new(), last_heartbeat_at: None }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DoctorCheckItem { pub label: String, pub status: String, pub detail: String, pub hint: Option<String> }

/// Sanitizes a diagnostic/state string before it reaches the UI: fingerprint redaction, then the legacy token mask.
fn sanitize(text: &str) -> String { redact_secrets(&redact_text_fingerprinted(text)) }

fn recovery_hint(label: &str, detail: &str) -> String {
    let t = format!("{label} {detail}").to_ascii_lowercase();
    if t.contains("0600") || t.contains("permission") {
        "chmod 600 ~/.paperwork/endpoint.json 명령으로 설정 파일 권한을 제한하세요.".into()
    } else if t.contains("server") || t.contains("https") {
        "https:// 서버 주소(로컬 개발은 http://localhost)로 다시 연결하세요.".into()
    } else if t.contains("folder") || t.contains("directory") {
        "폴더 경로가 존재하는지 확인하거나 '폴더 선택' 버튼으로 다시 지정하세요.".into()
    } else if t.contains("outbox") || t.contains("writable") {
        "~/.paperwork/outbox 폴더의 쓰기 권한을 확인하세요.".into()
    } else if t.contains("cli") {
        "로컬 CLI가 없어도 파일·셸 작업은 정상 동작합니다. 필요 시 PATH를 확인하세요.".into()
    } else if t.contains("legacy") {
        "기존 ~/.paperwork-bot 설정을 ~/.paperwork/endpoint.json으로 이전하세요.".into()
    } else {
        "웹 콘솔에서 페어링 상태를 확인한 뒤 진단을 다시 실행하세요.".into()
    }
}

pub fn parse_doctor_output(raw: &str) -> Vec<DoctorCheckItem> {
    let mut items = Vec::new();
    for line in raw.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let tag = line.strip_prefix("[OK]").or_else(|| line.strip_prefix("[PASS]")).map(|r| ("ok", r))
            .or_else(|| line.strip_prefix("[WARN]").or_else(|| line.strip_prefix("[WARNING]")).map(|r| ("warn", r)))
            .or_else(|| line.strip_prefix("[FAIL]").or_else(|| line.strip_prefix("[ERROR]")).map(|r| ("error", r)));
        if let Some((status, rest)) = tag {
            let (l, d) = rest.trim().split_once(':').unwrap_or(("Doctor", rest.trim()));
            let (label, detail) = (sanitize(l.trim()), sanitize(d.trim()));
            items.push(DoctorCheckItem { hint: (status != "ok").then(|| recovery_hint(&label, &detail)), label, status: status.into(), detail });
        }
    }
    if items.is_empty() {
        if let Some(first) = raw.lines().map(str::trim).find(|l| !l.is_empty() && !["Ready:", "Not ready:", "Protocol:"].iter().any(|p| l.starts_with(p))) {
            let detail = sanitize(first);
            items.push(DoctorCheckItem { label: "Configuration".into(), status: "error".into(), hint: Some(recovery_hint("config", &detail)), detail });
        }
    }
    items
}

fn format_unix_utc(raw_ts: u64) -> Option<String> {
    if raw_ts == 0 { return None; }
    let secs = if raw_ts > 9_999_999_999 { raw_ts / 1000 } else { raw_ts };
    let (days, rem) = ((secs / 86_400) as i64 + 719_468, secs % 86_400);
    let era = days.div_euclid(146_097);
    let doe = (days - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (day, month) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let year = yoe as i64 + era * 400 + i64::from(month <= 2);
    Some(format!("{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02} UTC", rem / 3600, (rem % 3600) / 60, rem % 60))
}

pub fn read_connected_workspace_state_from(config_path: &Path) -> ConnectedWorkspaceState {
    let Some(cfg) = fs::read_to_string(config_path).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) else {
        return ConnectedWorkspaceState::disconnected();
    };
    let text = |v: &Value, keys: &[&str]| keys.iter().find_map(|k| v.get(*k).and_then(Value::as_str)).map(str::trim).filter(|s| !s.is_empty()).map(sanitize);
    let Some(server_url) = text(&cfg, &["server_url", "serverUrl"]) else { return ConnectedWorkspaceState::disconnected() };
    let sibling = |name: &str| fs::read_to_string(config_path.with_file_name(name)).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let bot_name = sibling("credentials.json").and_then(|v| text(&v, &["botName", "bot_name"])).or_else(|| text(&cfg, &["bot_name", "endpoint_name", "botName"]));
    let folder_grants = cfg.get("allowed_folders").or_else(|| cfg.get("allowedFolders")).and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(|g| {
            let (p, m) = g.rsplit_once(':').filter(|(_, m)| matches!(*m, "ro" | "rw")).unwrap_or((g, "ro"));
            FolderGrantSummary { path: sanitize(p), mode: m.into() }
        }).collect()).unwrap_or_default();
    let hb = |v: &Value| text(v, &["last_heartbeat_at", "lastHeartbeatAt"])
        .or_else(|| ["last_heartbeat_at", "lastHeartbeatAt"].iter().find_map(|k| v.get(*k).and_then(Value::as_u64)).and_then(format_unix_utc));
    let last_heartbeat_at = hb(&cfg).or_else(|| sibling("state.json").and_then(|v| hb(&v)));
    ConnectedWorkspaceState { connected: true, server_url: Some(server_url), bot_name, folder_grants, last_heartbeat_at }
}

pub fn read_connected_workspace_state() -> ConnectedWorkspaceState {
    default_config_path().ok().map(|p| read_connected_workspace_state_from(&p)).unwrap_or_else(ConnectedWorkspaceState::disconnected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_doctor_lines_and_handles_empty_input() {
        assert!(parse_doctor_output(" \n ").is_empty());
        let rows = parse_doctor_output("Ready: 1 passed\n[OK] Server URL: HTTPS\n[WARN] Local CLIs: None\n[FAIL] Config: mode 0600\n");
        assert_eq!(rows.len(), 3);
        assert!(rows[0].status == "ok" && rows[0].hint.is_none() && rows[1].status == "warn" && rows[1].hint.is_some());
        assert!(rows[2].status == "error" && rows[2].hint.as_deref().unwrap().contains("600"));
    }

    #[test]
    fn doctor_output_fingerprints_secrets_before_reaching_the_ui() {
        let rows = parse_doctor_output("[FAIL] Auth: api_token=Zx9Qm2Lp7Vt4Rk8Wn3Bc password=HighEntropyPassw0rd!ForTesting\n");
        assert_eq!(rows[0].detail, "api_token=<redacted: 20 chars, sha256 8a91722e> password=[REDACTED]");
    }

    #[test]
    fn connected_workspace_state_serializes_without_exposing_secrets() {
        let dir = std::env::temp_dir().join(format!("pw-ws-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        assert!(!read_connected_workspace_state_from(&dir.join("missing.json")).connected);
        let cfg = dir.join("endpoint.json");
        fs::write(&cfg, r#"{"server_url":"https://paperwork.example.com","endpoint_name":"desk-1","allowed_folders":["/tmp/a:ro","/tmp/b:rw"],"token":"pcp_bot_supersecret","secret":"raw_key_99"}"#).unwrap();
        fs::write(dir.join("credentials.json"), r#"{"botName":"Mac Studio","tokenHash":"deadbeef0011"}"#).unwrap();
        fs::write(dir.join("state.json"), r#"{"lastHeartbeatAt":1760000000}"#).unwrap();
        let state = read_connected_workspace_state_from(&cfg);
        let encoded = serde_json::to_string(&state).unwrap();
        assert!(state.connected && state.bot_name.as_deref() == Some("Mac Studio") && state.folder_grants.len() == 2 && state.last_heartbeat_at.is_some());
        assert!(["token", "secret", "raw_key_99", "pcp_bot_supersecret", "deadbeef0011"].iter().all(|k| !encoded.contains(k)));
        let _ = fs::remove_dir_all(&dir);
    }
}
