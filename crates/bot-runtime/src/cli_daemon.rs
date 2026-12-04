use paperwork_bot_runtime::client::{
    build_enriched_heartbeat_payload, check_compatibility, run_heartbeat_daemon, send_bot_inbound,
    send_terminal_heartbeat, BackoffConfig, HeartbeatDaemonConfig, ShutdownSignal,
    ENV_TERMINAL_TOKEN, PROTOCOL_VERSION,
};
#[cfg(unix)]
use paperwork_bot_runtime::control_sock::{ControlSocketServer, DaemonTelemetry};
use paperwork_bot_runtime::state::{load_state, now_unix_secs, save_state_atomic, PersistedDaemonState};
use paperwork_bot_runtime::tls::TlsConfig;
use paperwork_bot_runtime::token::redact_secrets;
use paperwork_bot_runtime::wss_client::{run_wss_loop, WssClientConfig, WssHandler};
use paperwork_bot_runtime::wss_protocol::{terminal_ws_path, ClientWsFrame, ServerWsFrame};
use serde_json::{json, Value};
use std::env;
use std::io::{self, Read};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonTransportMode {
    Auto,
    Wss,
    Http,
}

impl DaemonTransportMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Ok(Self::Auto),
            "wss" => Ok(Self::Wss),
            "http" => Ok(Self::Http),
            other => Err(format!("invalid --transport {other:?}; expected auto|wss|http")),
        }
    }
}

fn read_stdin_to_string() -> Result<String, String> {
    let mut buf = String::new();
    io::stdin().read_to_string(&mut buf).map_err(|e| format!("failed to read stdin: {e}"))?;
    Ok(buf)
}

fn find_flag(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone())
}

fn require_flag(args: &[String], name: &str) -> Result<String, String> {
    find_flag(args, name).ok_or_else(|| format!("missing required flag {name}"))
}

fn parse_u64_flag(args: &[String], name: &str, default: u64) -> Result<u64, String> {
    find_flag(args, name)
        .as_deref()
        .map(|s| s.parse::<u64>().map_err(|_| format!("invalid {name}")))
        .transpose()
        .map(|v| v.unwrap_or(default))
}

pub fn cmd_heartbeat(args: &[String]) -> Result<Value, String> {
    let server = require_flag(args, "--server")?;
    let terminal_id = require_flag(args, "--terminal-id")?;
    let status = find_flag(args, "--status").unwrap_or_else(|| "online".to_string());
    let hostname = find_flag(args, "--hostname");
    let timeout_secs = parse_u64_flag(args, "--timeout-secs", 10)?;
    let payload = json!({ "status": status, "hostname": hostname });
    let resp = send_terminal_heartbeat(&server, &terminal_id, &payload, Duration::from_secs(timeout_secs))
        .map_err(|e| e.to_string())?;
    Ok(json!({ "ok": resp.is_success(), "status": resp.status, "body": redact_secrets(&resp.body) }))
}

struct DaemonWssHandler {
    cfg: HeartbeatDaemonConfig,
    shutdown: ShutdownSignal,
    max_iterations: Option<usize>,
    successes: usize,
    failures: usize,
    consecutive_failures: u32,
    last_rtt_ms: Option<u64>,
    last_heartbeat_at: Option<u64>,
    #[cfg(unix)]
    telemetry: Arc<DaemonTelemetry>,
}

impl DaemonWssHandler {
    fn persist_state(&self) {
        if let Some(state_path) = &self.cfg.state_path {
            let persisted = PersistedDaemonState {
                terminal_id: self.cfg.terminal_id.clone(),
                server_url: self.cfg.base_url.clone(),
                protocol_version: PROTOCOL_VERSION.to_string(),
                last_heartbeat_at: self.last_heartbeat_at,
                last_rtt_ms: self.last_rtt_ms,
                consecutive_failures: self.consecutive_failures,
            };
            let _ = save_state_atomic(state_path, &persisted);
        }
    }
}

impl WssHandler for DaemonWssHandler {
    fn build_heartbeat(&mut self, uptime_secs: u64, last_rtt_ms: Option<u64>) -> Option<String> {
        #[cfg(unix)]
        if self.telemetry.is_draining() && self.telemetry.active_children() == 0 {
            self.shutdown.trigger();
            return None;
        }
        #[cfg(unix)]
        let active_children = self.telemetry.active_children();
        #[cfg(not(unix))]
        let active_children = 0usize;
        let enriched = build_enriched_heartbeat_payload(
            &self.cfg.payload,
            uptime_secs,
            last_rtt_ms.or(self.last_rtt_ms),
            active_children,
        );
        serde_json::to_string(&ClientWsFrame::Heartbeat { telemetry: enriched["telemetry"].clone() }).ok()
    }

    fn on_heartbeat_ack(&mut self, rtt_ms: u64) {
        self.successes += 1;
        self.consecutive_failures = 0;
        self.last_rtt_ms = Some(rtt_ms);
        self.last_heartbeat_at = Some(now_unix_secs());
        #[cfg(unix)]
        {
            self.telemetry.record_rtt_ms(rtt_ms);
            self.telemetry.set_backoff_attempts(0);
            self.telemetry.set_consecutive_failures(0);
        }
        self.persist_state();
        if self.max_iterations.is_some_and(|m| self.successes >= m) {
            self.shutdown.trigger();
        }
    }

    fn on_frame(&mut self, frame: ServerWsFrame) -> Option<String> {
        if let ServerWsFrame::TerminalCommand { command_id, action, .. } = frame {
            if action == "stop" {
                self.shutdown.trigger();
            }
            return serde_json::to_string(&ClientWsFrame::CommandAck {
                command_id, ok: true, exit_code: Some(0), error: None,
            }).ok();
        }
        None
    }

    fn on_disconnect(&mut self, reason: &str) {
        self.failures += 1;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        #[cfg(unix)]
        self.telemetry.set_consecutive_failures(self.consecutive_failures);
        eprintln!(
            "[paperwork-bot] wss terminal '{}' disconnected: {}",
            self.cfg.terminal_id,
            redact_secrets(reason)
        );
        self.persist_state();
    }
}

fn run_wss_daemon(cfg: &HeartbeatDaemonConfig, compatibility_ok: Option<bool>) -> Result<Value, String> {
    let token = env::var(ENV_TERMINAL_TOKEN)
        .map_err(|_| format!("missing required environment variable {ENV_TERMINAL_TOKEN}"))?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(format!("environment variable {ENV_TERMINAL_TOKEN} is empty"));
    }
    let ws_path = terminal_ws_path(&cfg.terminal_id)?;
    let restored = cfg.state_path.as_deref().and_then(|p| load_state(p).ok().flatten());
    let shutdown = ShutdownSignal::new();
    #[cfg(unix)]
    let telemetry = Arc::new(DaemonTelemetry::new(&cfg.terminal_id));
    #[cfg(unix)]
    let _control_server = match &cfg.control_socket_path {
        Some(sock_path) => Some(ControlSocketServer::start(sock_path, telemetry.clone(), shutdown.clone()).map_err(|e| e.to_string())?),
        None => None,
    };

    let mut handler = DaemonWssHandler {
        cfg: cfg.clone(),
        shutdown: shutdown.clone(),
        max_iterations: cfg.max_iterations,
        successes: 0,
        failures: 0,
        consecutive_failures: restored.as_ref().map_or(0, |s| s.consecutive_failures),
        last_rtt_ms: restored.as_ref().and_then(|s| s.last_rtt_ms),
        last_heartbeat_at: restored.as_ref().and_then(|s| s.last_heartbeat_at),
        #[cfg(unix)]
        telemetry,
    };
    let wss_cfg = WssClientConfig {
        server_url: cfg.base_url.clone(),
        ws_path,
        bearer_token: token,
        company_id: None,
        connect_timeout: cfg.timeout,
        heartbeat_interval: cfg.interval,
        backoff: cfg.backoff,
        tls: TlsConfig::from_env(),
        max_sessions: None,
    };
    let summary = run_wss_loop(&wss_cfg, &shutdown, &mut handler).map_err(|e| e.to_string())?;
    Ok(json!({
        "transport": "wss",
        "iterations": summary.heartbeats_sent.max(summary.connections),
        "successes": handler.successes,
        "failures": handler.failures,
        "stopped_cleanly": summary.stopped_cleanly,
        "compatibility_ok": compatibility_ok,
        "last_rtt_ms": handler.last_rtt_ms,
        "fatalAuth": summary.fatal_auth,
        "fatalStatus": summary.fatal_status,
        "fatalCloseCode": summary.fatal_close_code,
    }))
}

pub fn cmd_daemon(args: &[String]) -> Result<Value, String> {
    let server = require_flag(args, "--server")?;
    let terminal_id = require_flag(args, "--terminal-id")?;
    let interval_secs = parse_u64_flag(args, "--interval-secs", 15)?;
    let max_iterations = find_flag(args, "--max-iterations")
        .as_deref()
        .map(|s| s.parse::<usize>().map_err(|_| "invalid --max-iterations".to_string()))
        .transpose()?;
    let mode = find_flag(args, "--transport").as_deref().map(DaemonTransportMode::parse).transpose()?.unwrap_or(DaemonTransportMode::Auto);
    let skip_compat = args.iter().any(|a| a == "--skip-compatibility");

    let cfg = HeartbeatDaemonConfig {
        base_url: server.clone(),
        terminal_id,
        payload: json!({ "status": "online" }),
        interval: Duration::from_secs(interval_secs.max(1)),
        timeout: Duration::from_secs(10),
        backoff: BackoffConfig::default(),
        max_iterations,
        state_path: find_flag(args, "--state-file").map(PathBuf::from),
        control_socket_path: find_flag(args, "--socket").map(PathBuf::from),
        check_compatibility_on_start: !skip_compat,
    };

    let (use_wss, compat_ok) = match mode {
        DaemonTransportMode::Wss => (true, None),
        DaemonTransportMode::Http => (false, None),
        DaemonTransportMode::Auto if skip_compat => (false, None),
        DaemonTransportMode::Auto => {
            let tok = env::var(ENV_TERMINAL_TOKEN).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            match check_compatibility(&server, tok.as_deref(), Duration::from_secs(10)) {
                Ok(res) if res.reachable => {
                    let has_wss = res.body["capabilities"].as_array().is_some_and(|c| c.iter().any(|v| v.as_str() == Some("terminal.outbound_wss.v1")));
                    (has_wss, Some(true))
                }
                _ => (false, Some(false)),
            }
        }
    };

    if use_wss {
        return run_wss_daemon(&cfg, compat_ok);
    }
    let mut http_cfg = cfg;
    if compat_ok.is_some() {
        http_cfg.check_compatibility_on_start = false;
    }
    let summary = run_heartbeat_daemon(&http_cfg, &ShutdownSignal::new()).map_err(|e| e.to_string())?;
    let mut val = serde_json::to_value(summary).map_err(|e| format!("failed to serialize summary: {e}"))?;
    if let Some(ok) = compat_ok {
        val["compatibility_ok"] = json!(ok);
    }
    Ok(val)
}

pub fn cmd_inbound(args: &[String]) -> Result<Value, String> {
    let server = require_flag(args, "--server")?;
    let bot_id = require_flag(args, "--bot-id")?;
    let timeout_secs = parse_u64_flag(args, "--timeout-secs", 15)?;
    let raw = read_stdin_to_string()?;
    let payload: Value = serde_json::from_str(raw.trim()).map_err(|e| format!("invalid inbound JSON: {e}"))?;
    let resp = send_bot_inbound(&server, &bot_id, &payload, Duration::from_secs(timeout_secs)).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": resp.is_success(), "status": resp.status, "body": redact_secrets(&resp.body) }))
}
