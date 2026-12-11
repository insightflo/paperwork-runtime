//! Synchronous pure-Rust WSS client (`tungstenite` + `rustls`) with jittered backoff reconnect.

use crate::dpop_signer::DpopKeyPair;
use crate::client::{BackoffConfig, BackoffState, ClientError, ShutdownSignal};
use crate::http_transport::parse_server_url;
use crate::tls::{build_client_config, connect_tcp_with_timeout, TlsConfig};
use crate::token::redact_secrets;
use crate::wss_protocol::{
    derive_ws_url, is_fatal_auth_close, is_fatal_upgrade_status, ServerWsFrame, WSS_MAX_FRAME_BYTES,
};
use std::io::ErrorKind;
use std::net::TcpStream;
use std::time::{Duration, Instant};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::protocol::WebSocketConfig;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{client_tls_with_config, Connector, Error as WsError, HandshakeError, Message, WebSocket};

const POLL_SLICE: Duration = Duration::from_millis(250);

#[derive(Debug, Clone)]
pub struct WssClientConfig {
    pub server_url: String,
    pub ws_path: String,
    pub bearer_token: String,
    pub company_id: Option<String>,
    pub connect_timeout: Duration,
    pub heartbeat_interval: Duration,
    pub backoff: BackoffConfig,
    pub tls: TlsConfig,
    pub max_sessions: Option<usize>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WssRunSummary {
    pub connections: usize,
    pub heartbeats_sent: usize,
    pub frames_received: usize,
    pub disconnects: usize,
    pub fatal_auth: bool,
    pub fatal_status: Option<u16>,
    pub fatal_close_code: Option<u16>,
    pub stopped_cleanly: bool,
}

pub trait WssHandler {
    fn build_heartbeat(&mut self, _uptime_secs: u64, _last_rtt_ms: Option<u64>) -> Option<String> {
        None
    }
    fn on_connected(&mut self) {}
    fn on_heartbeat_ack(&mut self, _rtt_ms: u64) {}
    fn on_frame(&mut self, _frame: ServerWsFrame) -> Option<String> {
        None
    }
    fn on_disconnect(&mut self, _reason: &str) {}
}

enum DialOutcome {
    Connected(Box<WebSocket<MaybeTlsStream<TcpStream>>>),
    FatalStatus(u16),
    Transient(String),
}

fn set_poll_read_timeout(stream: &mut MaybeTlsStream<TcpStream>, timeout: Duration) {
    match stream {
        MaybeTlsStream::Plain(tcp) => {
            let _ = tcp.set_read_timeout(Some(timeout));
        }
        MaybeTlsStream::Rustls(tls_stream) => {
            let _ = tls_stream.get_mut().set_read_timeout(Some(timeout));
        }
        _ => {}
    }
}

fn dial_wss(cfg: &WssClientConfig, dpop: Option<&DpopKeyPair>) -> Result<DialOutcome, ClientError> {
    if cfg.bearer_token.trim().is_empty()
        || cfg.bearer_token.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ClientError::new("invalid bearer token for WSS connection"));
    }
    let parsed = parse_server_url(&cfg.server_url).map_err(ClientError::new)?;
    let ws_url = derive_ws_url(&cfg.server_url, &cfg.ws_path).map_err(ClientError::new)?;

    let mut req = ws_url
        .as_str()
        .into_client_request()
        .map_err(|e| ClientError::new(format!("invalid WS request: {e}")))?;
    let auth_val = HeaderValue::from_str(&format!("Bearer {}", cfg.bearer_token))
        .map_err(|_| ClientError::new("invalid Authorization header value"))?;
    req.headers_mut().insert("Authorization", auth_val);
    if let Some(key) = dpop {
        let proof = key
            .sign_proof_now("GET", ws_url.as_str(), Some(&cfg.bearer_token))
            .map_err(|e| ClientError::new(e.to_string()))?;
        let proof_val = HeaderValue::from_str(&proof).map_err(|_| ClientError::new("invalid DPoP header value"))?;
        req.headers_mut().insert("DPoP", proof_val);
    }
    if let Some(company_id) = cfg.company_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let company_val = HeaderValue::from_str(company_id)
            .map_err(|_| ClientError::new("invalid X-Company-Id header value"))?;
        req.headers_mut().insert("X-Company-Id", company_val);
    }

    let tcp = match connect_tcp_with_timeout(&parsed.host, parsed.port, cfg.connect_timeout) {
        Ok(s) => s,
        Err(e) => return Ok(DialOutcome::Transient(e)),
    };
    let connector = if parsed.is_https() {
        let rustls_cfg = build_client_config(&cfg.tls).map_err(ClientError::new)?;
        Connector::Rustls(rustls_cfg)
    } else {
        Connector::Plain
    };
    let ws_cfg = WebSocketConfig {
        max_message_size: Some(WSS_MAX_FRAME_BYTES),
        max_frame_size: Some(WSS_MAX_FRAME_BYTES),
        ..Default::default()
    };

    match client_tls_with_config(req, tcp, Some(ws_cfg), Some(connector)) {
        Ok((mut ws, _resp)) => {
            set_poll_read_timeout(ws.get_mut(), POLL_SLICE);
            Ok(DialOutcome::Connected(Box::new(ws)))
        }
        Err(HandshakeError::Failure(WsError::Http(resp))) => {
            let status = resp.status().as_u16();
            if is_fatal_upgrade_status(status) {
                Ok(DialOutcome::FatalStatus(status))
            } else {
                Ok(DialOutcome::Transient(format!("WSS upgrade HTTP {status}")))
            }
        }
        Err(HandshakeError::Failure(err)) => {
            Ok(DialOutcome::Transient(redact_secrets(&format!("WSS handshake failed: {err}"))))
        }
        Err(HandshakeError::Interrupted(_)) => {
            Ok(DialOutcome::Transient("WSS handshake interrupted".into()))
        }
    }
}

fn is_read_timeout(err: &WsError) -> bool {
    matches!(
        err,
        WsError::Io(io_err) if matches!(io_err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut)
    )
}

enum SessionEnd {
    Shutdown,
    FatalClose(u16),
    Disconnected(String),
}

fn run_session(
    ws: &mut WebSocket<MaybeTlsStream<TcpStream>>,
    cfg: &WssClientConfig,
    shutdown: &ShutdownSignal,
    handler: &mut dyn WssHandler,
    summary: &mut WssRunSummary,
    started: Instant,
) -> SessionEnd {
    let mut last_hb_sent_at: Option<Instant> = None;
    let mut awaiting_hb_ack_since: Option<Instant> = None;
    let mut last_rtt_ms: Option<u64> = None;

    while !shutdown.is_triggered() {
        let should_send_hb = last_hb_sent_at.is_none_or(|t| t.elapsed() >= cfg.heartbeat_interval);
        if should_send_hb {
            if let Some(payload) = handler.build_heartbeat(started.elapsed().as_secs(), last_rtt_ms) {
                if let Err(err) = ws.send(Message::Text(payload)) {
                    return SessionEnd::Disconnected(redact_secrets(&format!("WSS send failed: {err}")));
                }
                summary.heartbeats_sent += 1;
                awaiting_hb_ack_since = Some(Instant::now());
            }
            last_hb_sent_at = Some(Instant::now());
        }

        match ws.read() {
            Ok(Message::Text(txt)) => {
                summary.frames_received += 1;
                if let Ok(frame) = serde_json::from_str::<ServerWsFrame>(txt.as_ref()) {
                    match &frame {
                        ServerWsFrame::HeartbeatAck { .. } => {
                            if let Some(sent_at) = awaiting_hb_ack_since.take() {
                                let rtt = sent_at.elapsed().as_millis() as u64;
                                last_rtt_ms = Some(rtt);
                                handler.on_heartbeat_ack(rtt);
                            }
                        }
                        ServerWsFrame::TerminalRevoked { .. } => {
                            let _ = ws.close(None);
                            return SessionEnd::FatalClose(crate::wss_protocol::WS_CLOSE_TERMINAL_REVOKED);
                        }
                        _ => {}
                    }
                    if let Some(reply) = handler.on_frame(frame) {
                        if let Err(err) = ws.send(Message::Text(reply)) {
                            return SessionEnd::Disconnected(redact_secrets(&format!("WSS reply failed: {err}")));
                        }
                    }
                }
            }
            Ok(Message::Ping(data)) => {
                let _ = ws.send(Message::Pong(data));
            }
            Ok(Message::Close(frame)) => {
                let code = frame.as_ref().map(|f| u16::from(f.code)).unwrap_or(1000);
                if is_fatal_auth_close(code) {
                    return SessionEnd::FatalClose(code);
                }
                return SessionEnd::Disconnected(format!("server closed WS ({code})"));
            }
            Ok(_) => {}
            Err(ref err) if is_read_timeout(err) => continue,
            Err(err) => {
                return SessionEnd::Disconnected(redact_secrets(&format!("WSS read failed: {err}")));
            }
        }
    }

    let _ = ws.close(None);
    SessionEnd::Shutdown
}

/// Runs the persistent outbound WSS reconnect loop until `shutdown` triggers or a fatal auth status/close occurs.
pub fn run_wss_loop(
    cfg: &WssClientConfig,
    shutdown: &ShutdownSignal,
    handler: &mut dyn WssHandler,
) -> Result<WssRunSummary, ClientError> {
    run_wss_loop_with_dpop(cfg, shutdown, handler, None)
}

/// [`run_wss_loop`] that attaches a fresh `DPoP` proof to every upgrade handshake when `dpop` is set.
pub fn run_wss_loop_with_dpop(
    cfg: &WssClientConfig,
    shutdown: &ShutdownSignal,
    handler: &mut dyn WssHandler,
    dpop: Option<&DpopKeyPair>,
) -> Result<WssRunSummary, ClientError> {
    let mut summary = WssRunSummary { stopped_cleanly: true, ..Default::default() };
    let mut backoff = BackoffState::new(cfg.backoff);
    let started = Instant::now();
    let mut attempts = 0usize;

    while !shutdown.is_triggered() {
        if cfg.max_sessions.is_some_and(|max| attempts >= max) {
            break;
        }
        attempts += 1;

        match dial_wss(cfg, dpop)? {
            DialOutcome::FatalStatus(status) => {
                summary.fatal_auth = true;
                summary.fatal_status = Some(status);
                break;
            }
            DialOutcome::Transient(reason) => {
                summary.disconnects += 1;
                handler.on_disconnect(&reason);
            }
            DialOutcome::Connected(mut ws) => {
                summary.connections += 1;
                backoff.reset();
                handler.on_connected();
                match run_session(&mut ws, cfg, shutdown, handler, &mut summary, started) {
                    SessionEnd::Shutdown => break,
                    SessionEnd::FatalClose(code) => {
                        summary.fatal_auth = true;
                        summary.fatal_close_code = Some(code);
                        break;
                    }
                    SessionEnd::Disconnected(reason) => {
                        summary.disconnects += 1;
                        handler.on_disconnect(&reason);
                    }
                }
            }
        }

        if cfg.max_sessions.is_some_and(|max| attempts >= max) {
            break;
        }
        let delay = backoff.next_delay();
        if shutdown.wait_or_sleep(delay) {
            break;
        }
    }

    Ok(summary)
}
