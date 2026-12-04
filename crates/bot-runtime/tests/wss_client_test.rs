use paperwork_bot_runtime::client::{BackoffConfig, ShutdownSignal};
use paperwork_bot_runtime::tls::TlsConfig;
use paperwork_bot_runtime::wss_client::{run_wss_loop, WssClientConfig, WssHandler};
use paperwork_bot_runtime::wss_protocol::{ClientWsFrame, ServerWsFrame};
use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde_json::json;
use std::io::Read;
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::protocol::CloseFrame;
use tungstenite::{accept_hdr, handshake::server::Request, Message};

fn make_cert(san_host: &str) -> (String, Arc<ServerConfig>) {
    let ca_key = KeyPair::generate().unwrap();
    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();
    let srv_key = KeyPair::generate().unwrap();
    let srv_params = CertificateParams::new(vec![san_host.to_string()]).unwrap();
    let srv_cert = srv_params.signed_by(&srv_key, &ca_cert, &ca_key).unwrap();
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let server_cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(srv_cert.der().to_vec())],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(srv_key.serialize_der())),
        )
        .unwrap();
    (ca_cert.pem(), Arc::new(server_cfg))
}

struct RecordingHandler {
    frames: Arc<Mutex<Vec<ServerWsFrame>>>,
    shutdown_on_cmd: Option<ShutdownSignal>,
}

impl WssHandler for RecordingHandler {
    fn build_heartbeat(&mut self, uptime_secs: u64, _last_rtt_ms: Option<u64>) -> Option<String> {
        Some(serde_json::to_string(&ClientWsFrame::Heartbeat {
            telemetry: json!({ "os": "macos", "uptimeSecs": uptime_secs }),
        }).unwrap())
    }
    fn on_frame(&mut self, frame: ServerWsFrame) -> Option<String> {
        let reply = match &frame {
            ServerWsFrame::TerminalCommand { command_id, .. } => Some(
                serde_json::to_string(&ClientWsFrame::CommandAck {
                    command_id: command_id.clone(), ok: true, exit_code: Some(0), error: None,
                }).unwrap(),
            ),
            _ => None,
        };
        let is_cmd = matches!(&frame, ServerWsFrame::TerminalCommand { .. });
        self.frames.lock().unwrap().push(frame);
        if is_cmd {
            if let Some(sig) = &self.shutdown_on_cmd { sig.trigger(); }
        }
        reply
    }
}

fn base_cfg(server_url: String, tls: TlsConfig) -> WssClientConfig {
    WssClientConfig {
        server_url,
        ws_path: "/api/enterprise-bots/terminals/term-1/ws".into(),
        bearer_token: "pcp_term_wss_secret".into(),
        company_id: Some("co-1".into()),
        connect_timeout: Duration::from_secs(3),
        heartbeat_interval: Duration::from_secs(30),
        backoff: BackoffConfig { initial_ms: 20, max_ms: 60, multiplier: 2, jitter_percent: 0 },
        tls,
        max_sessions: Some(3),
    }
}

#[test]
#[allow(clippy::result_large_err)]
fn wss_tls_verifies_header_auth_and_roundtrips_heartbeat_and_command() {
    let (ca_pem, srv_cfg) = make_cert("localhost");
    let ns = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let ca_path = std::env::temp_dir().join(format!("pwork-wss-ca-{}-{ns}.pem", std::process::id()));
    std::fs::write(&ca_path, ca_pem).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        let (tcp, _) = listener.accept().unwrap();
        let tls = StreamOwned::new(ServerConnection::new(srv_cfg).unwrap(), tcp);
        let mut saw_auth = false;
        let mut saw_company = false;
        let mut ws = accept_hdr(tls, |req: &Request, resp| {
            saw_auth = req.headers().get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer pcp_term_wss_secret");
            saw_company = req.headers().get("x-company-id").and_then(|v| v.to_str().ok()) == Some("co-1");
            Ok(resp)
        }).unwrap();
        assert!(saw_auth && saw_company);
        let hb = ws.read().unwrap().into_text().unwrap();
        assert!(hb.contains("\"heartbeat\""));
        ws.send(Message::Text(r#"{"type":"heartbeat.ack","ok":true}"#.into())).unwrap();
        ws.send(Message::Text(r#"{"type":"terminal.command","commandId":"cmd-1","terminalId":"term-1","companyId":"co-1","action":"exec"}"#.into())).unwrap();
        let ack = ws.read().unwrap().into_text().unwrap();
        assert!(ack.contains("cmd-1") && ack.contains("\"command_ack\""));
    });

    let shutdown = ShutdownSignal::new();
    let frames = Arc::new(Mutex::new(Vec::new()));
    let mut handler = RecordingHandler { frames: frames.clone(), shutdown_on_cmd: Some(shutdown.clone()) };
    let cfg = base_cfg(format!("https://localhost:{port}"), TlsConfig::with_ca_cert(&ca_path));
    let summary = run_wss_loop(&cfg, &shutdown, &mut handler).unwrap();
    srv.join().unwrap();
    let _ = std::fs::remove_file(&ca_path);
    assert_eq!(summary.connections, 1);
    assert_eq!(summary.heartbeats_sent, 1);
    assert!(frames.lock().unwrap().iter().any(|f| matches!(f, ServerWsFrame::TerminalCommand { .. })));
}

#[test]
fn wss_untrusted_ca_fails_closed_before_sending_bearer_token() {
    let (_ca_pem, srv_cfg) = make_cert("localhost");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let rx_bytes = Arc::new(AtomicUsize::new(0));
    let rx_copy = rx_bytes.clone();
    let srv = thread::spawn(move || {
        let (tcp, _) = listener.accept().unwrap();
        let _ = tcp.set_read_timeout(Some(Duration::from_secs(2)));
        let mut tls = StreamOwned::new(ServerConnection::new(srv_cfg).unwrap(), tcp);
        let mut buf = [0u8; 512];
        if let Ok(n) = tls.read(&mut buf) {
            rx_copy.fetch_add(n, Ordering::SeqCst);
        }
    });

    let shutdown = ShutdownSignal::new();
    let mut handler = RecordingHandler { frames: Arc::new(Mutex::new(Vec::new())), shutdown_on_cmd: None };
    let mut cfg = base_cfg(format!("https://localhost:{port}"), TlsConfig::default());
    cfg.max_sessions = Some(1);
    let summary = run_wss_loop(&cfg, &shutdown, &mut handler).unwrap();
    srv.join().unwrap();
    assert_eq!(summary.connections, 0);
    assert_eq!(summary.disconnects, 1);
    assert_eq!(rx_bytes.load(Ordering::SeqCst), 0);
}

#[test]
fn wss_reconnects_after_drop_and_stops_on_4003_and_http_401() {
    // 1. Transient drop -> reconnects cleanly -> 4003 close stops immediately without 3rd attempt
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = thread::spawn(move || {
        let (s1, _) = listener.accept().unwrap();
        let mut ws1 = tungstenite::accept(s1).unwrap();
        let _ = ws1.read();
        drop(ws1);

        let (s2, _) = listener.accept().unwrap();
        let mut ws2 = tungstenite::accept(s2).unwrap();
        let _ = ws2.read();
        ws2.close(Some(CloseFrame {
            code: CloseCode::from(4003),
            reason: "terminal_revoked".into(),
        })).unwrap();
        let _ = ws2.flush();
    });

    let shutdown = ShutdownSignal::new();
    let mut handler = RecordingHandler { frames: Arc::new(Mutex::new(Vec::new())), shutdown_on_cmd: None };
    let mut cfg = base_cfg(format!("http://{addr}"), TlsConfig::default());
    cfg.max_sessions = Some(5);
    let summary = run_wss_loop(&cfg, &shutdown, &mut handler).unwrap();
    srv.join().unwrap();
    assert_eq!(summary.connections, 2);
    assert!(summary.fatal_auth);
    assert_eq!(summary.fatal_close_code, Some(4003));

    // 2. HTTP 401 on upgrade -> fatal stop after 1 attempt
    let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr2 = listener2.local_addr().unwrap();
    let srv2 = thread::spawn(move || {
        use std::io::Write;
        let (mut s, _) = listener2.accept().unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf);
        let _ = s.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    });
    let mut cfg2 = base_cfg(format!("http://{addr2}"), TlsConfig::default());
    cfg2.max_sessions = Some(5);
    let summary2 = run_wss_loop(&cfg2, &ShutdownSignal::new(), &mut handler).unwrap();
    srv2.join().unwrap();
    assert!(summary2.fatal_auth);
    assert_eq!(summary2.fatal_status, Some(401));
    assert_eq!(summary2.connections, 0);
}

#[test]
fn wss_exits_promptly_on_shutdown_signal() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = thread::spawn(move || {
        let (s, _) = listener.accept().unwrap();
        let mut ws = tungstenite::accept(s).unwrap();
        while ws.read().is_ok() {}
    });
    let shutdown = ShutdownSignal::new();
    let sig = shutdown.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(80));
        sig.trigger();
    });
    let t0 = Instant::now();
    let mut handler = RecordingHandler { frames: Arc::new(Mutex::new(Vec::new())), shutdown_on_cmd: None };
    let summary = run_wss_loop(&base_cfg(format!("http://{addr}"), TlsConfig::default()), &shutdown, &mut handler).unwrap();
    assert!(t0.elapsed() < Duration::from_secs(2));
    assert!(summary.stopped_cleanly);
    let _ = srv.join();
}
