#![cfg(unix)]
#[allow(dead_code)]
mod common;

use common::TempDir;
use paperwork_bot_runtime::token::sha256_hex;
use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::protocol::CloseFrame;
use tungstenite::Message;

fn bot_bin() -> &'static str {
    env!("CARGO_BIN_EXE_paperwork-bot")
}

fn make_tls_server() -> (String, Arc<ServerConfig>) {
    let ca_key = KeyPair::generate().unwrap();
    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();
    let srv_key = KeyPair::generate().unwrap();
    let srv_cert = CertificateParams::new(vec!["localhost".into()])
        .unwrap()
        .signed_by(&srv_key, &ca_cert, &ca_key)
        .unwrap();
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(srv_cert.der().to_vec())],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(srv_key.serialize_der())),
        )
        .unwrap();
    (ca_cert.pem(), Arc::new(cfg))
}

#[test]
fn cli_daemon_wss_over_tls_exits_cleanly_on_4003_without_leaking_secrets() {
    let dir = TempDir::new("cli-wss-4003");
    let (ca_pem, srv_cfg) = make_tls_server();
    let ca_path = dir.join("ca.pem");
    fs::write(&ca_path, ca_pem).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        let (tcp, _) = listener.accept().unwrap();
        let tls = StreamOwned::new(ServerConnection::new(srv_cfg).unwrap(), tcp);
        let mut ws = tungstenite::accept(tls).unwrap();
        let hb = ws.read().unwrap().into_text().unwrap();
        assert!(hb.contains("\"heartbeat\""));
        ws.send(Message::Text(r#"{"type":"heartbeat.ack","ok":true}"#.into())).unwrap();
        ws.close(Some(CloseFrame { code: CloseCode::from(4003), reason: "terminal_revoked".into() })).unwrap();
        let _ = ws.flush();
    });

    let token = "pcp_term_e2e_cli_secret_999";
    let state_path = dir.join("state.json");
    let out = Command::new(bot_bin())
        .env("HOME", dir.path())
        .env("PAPERWORK_TERMINAL_TOKEN", token)
        .env("PAPERWORK_BOT_CA_CERT", &ca_path)
        .args([
            "daemon",
            "--server", &format!("https://localhost:{port}"),
            "--terminal-id", "term-e2e",
            "--transport", "wss",
            "--interval-secs", "1",
            "--state-file", state_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    srv.join().unwrap();

    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!stdout.contains(token) && !stderr.contains(token));
    let summary: Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(summary["transport"], "wss");
    assert_eq!(summary["fatalAuth"], true);
    assert_eq!(summary["fatalCloseCode"], 4003);
    let state_txt = fs::read_to_string(&state_path).unwrap();
    assert!(!state_txt.contains(token));
}

#[test]
fn cli_daemon_loopback_http_non_regression() {
    let dir = TempDir::new("cli-http-compat");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = thread::spawn(move || {
        for _ in 0..2 {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
        }
    });
    let out = Command::new(bot_bin())
        .env("HOME", dir.path())
        .env("PAPERWORK_TERMINAL_TOKEN", "pcp_term_http_ok")
        .args([
            "daemon", "--server", &format!("http://{addr}"),
            "--terminal-id", "term-http", "--transport", "http",
            "--interval-secs", "1", "--max-iterations", "1",
        ])
        .output()
        .unwrap();
    srv.join().unwrap();
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let summary: Value = serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim()).unwrap();
    assert_eq!(summary["successes"], 1);
}

#[test]
fn cli_endpoint_run_wss_wakes_poll_sleep_immediately_on_task_push() {
    let dir = TempDir::new("cli-ep-wss-wake");
    fs::create_dir_all(dir.join("work")).unwrap();
    fs::write(dir.join("work/hi.txt"), "hello").unwrap();
    let token = "endpoint-wss-secret-0123456789abcdef";

    let http_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = http_listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{port}");
    fs::write(dir.join("endpoint.json"), json!({
        "server_url": base_url, "endpoint_name": "wake-ep",
        "allowed_folders": [format!("{}:ro", dir.join("work").display())]
    }).to_string()).unwrap();
    fs::write(dir.join("credentials.json"), json!({
        "deviceId": "dev-wake", "botName": "wake-ep", "companyId": "co-wake",
        "serverUrl": base_url, "tokenHash": sha256_hex(token),
        "issuedAtMs": 0, "expiresAtMs": u64::MAX, "allowedFolders": []
    }).to_string()).unwrap();
    fs::write(dir.join("device.token"), token).unwrap();
    fs::set_permissions(dir.join("device.token"), fs::Permissions::from_mode(0o600)).unwrap();

    let work_file = dir.join("work/hi.txt").to_string_lossy().into_owned();
    let srv = thread::spawn(move || {
        use std::sync::atomic::{AtomicBool, Ordering};
        let first_poll_done = Arc::new(AtomicBool::new(false));
        let mut ws_thread = None;
        let mut poll_count = 0usize;
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let (mut s, _) = http_listener.accept().unwrap();
            let mut peek_buf = [0u8; 4096];
            let pn = s.peek(&mut peek_buf).unwrap();
            let peeked = String::from_utf8_lossy(&peek_buf[..pn]).to_ascii_lowercase();
            if peeked.contains("upgrade: websocket") {
                let mut ws = tungstenite::accept(s).unwrap();
                let flag = first_poll_done.clone();
                ws_thread = Some(thread::spawn(move || {
                    while !flag.load(Ordering::SeqCst) {
                        thread::sleep(Duration::from_millis(10));
                    }
                    thread::sleep(Duration::from_millis(40));
                    let _ = ws.send(Message::Text(r#"{"type":"endpoint.tasks_available","deviceId":"dev-wake","taskId":"t-wake"}"#.into()));
                    thread::sleep(Duration::from_millis(500));
                }));
                continue;
            }
            let mut buf = [0u8; 4096];
            let n = s.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            let body = if req.starts_with("POST /api/endpoints/dev-wake/tasks/poll") {
                poll_count += 1;
                if poll_count == 2 {
                    json!({"tasks":[{"taskId":"t-wake","kind":"read_file","targetPath":work_file}]}).to_string()
                } else {
                    "{}".to_string()
                }
            } else {
                "{}".to_string()
            };
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            if req.starts_with("POST /api/endpoints/dev-wake/tasks/poll") && poll_count == 1 {
                first_poll_done.store(true, Ordering::SeqCst);
            }
            if req.contains("/tasks/t-wake/ack") {
                break;
            }
        }
        if let Some(h) = ws_thread { let _ = h.join(); }
    });

    let t0 = Instant::now();
    let out = Command::new(bot_bin())
        .env("HOME", dir.path())
        .env_remove("PAPERWORK_ENDPOINT_TOKEN")
        .args([
            "endpoint-run",
            "--config", dir.join("endpoint.json").to_str().unwrap(),
            "--cred", dir.join("credentials.json").to_str().unwrap(),
            "--audit-log", dir.join("audit.jsonl").to_str().unwrap(),
            "--poll-ms", "60000", "--heartbeat-ms", "60000", "--max-ticks", "2",
            "--transport", "wss",
        ])
        .output()
        .unwrap();
    srv.join().unwrap();
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    // Proves 60,000ms poll sleep woke immediately via Condvar on EndpointTasksAvailable!
    assert!(t0.elapsed() < Duration::from_secs(5), "elapsed: {:?}", t0.elapsed());
    let summary: Value = serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim()).unwrap();
    assert_eq!(summary["acked"], 1);
}
