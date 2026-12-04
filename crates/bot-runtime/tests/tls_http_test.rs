use paperwork_bot_runtime::client::{http_get_json, http_post_json, ClientError};
use paperwork_bot_runtime::http_transport::http_request_json;
use paperwork_bot_runtime::tls::{TlsConfig, ENV_CA_CERT};
use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde_json::json;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct CertBundle {
    ca_pem: String,
    server_cfg: Arc<ServerConfig>,
}

fn make_cert_bundle(san_host: &str, expired: bool) -> CertBundle {
    let ca_key = KeyPair::generate().unwrap();
    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();

    let srv_key = KeyPair::generate().unwrap();
    let mut srv_params = CertificateParams::new(vec![san_host.to_string()]).unwrap();
    if expired {
        let past = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        srv_params.not_before = (past - Duration::from_secs(86400)).into();
        srv_params.not_after = past.into();
    }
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

    CertBundle { ca_pem: ca_cert.pem(), server_cfg: Arc::new(server_cfg) }
}

fn write_temp_ca(tag: &str, pem: &str) -> PathBuf {
    let ns = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let p = std::env::temp_dir().join(format!("pwork-ca-{tag}-{}-{ns}.pem", std::process::id()));
    std::fs::write(&p, pem).unwrap();
    p
}

fn spawn_tls_server(
    server_cfg: Arc<ServerConfig>,
    response: &'static str,
) -> (u16, Arc<AtomicUsize>, thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let received_bytes = Arc::new(AtomicUsize::new(0));
    let counter = received_bytes.clone();
    let handle = thread::spawn(move || {
        let (tcp, _) = listener.accept().unwrap();
        let _ = tcp.set_read_timeout(Some(Duration::from_secs(3)));
        let Ok(conn) = ServerConnection::new(server_cfg) else { return String::new() };
        let mut tls = StreamOwned::new(conn, tcp);
        let mut buf = [0u8; 4096];
        let mut req = Vec::new();
        loop {
            match tls.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    counter.fetch_add(n, Ordering::SeqCst);
                    req.extend_from_slice(&buf[..n]);
                    if req.windows(4).any(|w| w == b"\r\n\r\n") { break; }
                }
                Err(_) => break,
            }
        }
        let _ = tls.write_all(response.as_bytes());
        let _ = tls.flush();
        tls.conn.send_close_notify();
        let _ = tls.conn.complete_io(&mut tls.sock);
        String::from_utf8_lossy(&req).into_owned()
    });
    (port, received_bytes, handle)
}

#[test]
fn valid_tls_supports_get_post_and_chunked_encoding() {
    let bundle = make_cert_bundle("localhost", false);
    let ca_path = write_temp_ca("valid", &bundle.ca_pem);
    let tls = TlsConfig::with_ca_cert(&ca_path);

    let chunked_resp = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"ok\":t\r\n5\r\nrue}\n\r\n0\r\n\r\n";
    let (port, _, srv) = spawn_tls_server(bundle.server_cfg.clone(), chunked_resp);
    let (status, body) = http_request_json(
        &format!("https://localhost:{port}"),
        "GET",
        "/api/enterprise-bots/compatibility",
        Some("pcp_term_secret99"),
        None,
        Duration::from_secs(5),
        &tls,
    ).expect("chunked HTTPS GET");
    assert_eq!(status, 200);
    assert_eq!(body.trim(), "{\"ok\":true}");
    let req = srv.join().unwrap();
    assert!(req.contains("Authorization: Bearer pcp_term_secret99"));

    let _guard = ENV_LOCK.lock().unwrap();
    let prev = std::env::var_os(ENV_CA_CERT);
    std::env::set_var(ENV_CA_CERT, &ca_path);
    let ok_resp = "HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}";
    let (port2, _, srv2) = spawn_tls_server(bundle.server_cfg.clone(), ok_resp);
    let get_res = http_get_json(
        &format!("https://localhost:{port2}"),
        "/api/enterprise-bots/compatibility",
        Some("pcp_term_secret99"),
        Duration::from_secs(5),
    ).expect("client HTTPS GET");
    assert_eq!(get_res.status, 200);
    let _ = srv2.join();

    let (port3, _, srv3) = spawn_tls_server(bundle.server_cfg, ok_resp);
    let res = http_post_json(
        &format!("https://localhost:{port3}"),
        "/api/enterprise-bots/terminals/t1/heartbeat",
        "pcp_term_secret99",
        &json!({"telemetry":{"os":"macos"}}),
        Duration::from_secs(5),
    ).expect("client HTTPS POST");
    match prev {
        Some(v) => std::env::set_var(ENV_CA_CERT, v),
        None => std::env::remove_var(ENV_CA_CERT),
    }
    let _ = std::fs::remove_file(&ca_path);
    assert_eq!(res.status, 200);
    assert_eq!(res.body, "{\"ok\":true}");
    let _ = srv3.join();
}

#[test]
fn untrusted_ca_fails_closed_before_transmitting_bearer() {
    let bundle = make_cert_bundle("localhost", false);
    let (port, rx_bytes, srv) = spawn_tls_server(bundle.server_cfg, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
    let err = http_request_json(
        &format!("https://localhost:{port}"),
        "POST",
        "/api/enterprise-bots/terminals/t1/heartbeat",
        Some("pcp_term_never_sent_secret"),
        Some(b"{}"),
        Duration::from_secs(5),
        &TlsConfig::default(),
    ).unwrap_err();
    let _ = srv.join();
    assert_eq!(rx_bytes.load(Ordering::SeqCst), 0, "Bearer token must NEVER be sent over untrusted TLS");
    assert!(!err.contains("never_sent_secret"), "{err}");
    assert!(err.contains("TLS handshake failed"), "{err}");
}

#[test]
fn hostname_mismatch_and_expired_cert_fail_closed() {
    let mismatch = make_cert_bundle("wrong.example.com", false);
    let ca_m = write_temp_ca("mismatch", &mismatch.ca_pem);
    let (port_m, rx_m, srv_m) = spawn_tls_server(mismatch.server_cfg, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
    let err_m = http_request_json(
        &format!("https://localhost:{port_m}"),
        "GET",
        "/health",
        Some("pcp_term_secret"),
        None,
        Duration::from_secs(5),
        &TlsConfig::with_ca_cert(&ca_m),
    ).unwrap_err();
    let _ = srv_m.join();
    let _ = std::fs::remove_file(&ca_m);
    assert_eq!(rx_m.load(Ordering::SeqCst), 0);
    assert!(err_m.contains("TLS handshake failed"), "{err_m}");

    let expired = make_cert_bundle("localhost", true);
    let ca_e = write_temp_ca("expired", &expired.ca_pem);
    let (port_e, rx_e, srv_e) = spawn_tls_server(expired.server_cfg, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
    let err_e = http_request_json(
        &format!("https://localhost:{port_e}"),
        "GET",
        "/health",
        Some("pcp_term_secret"),
        None,
        Duration::from_secs(5),
        &TlsConfig::with_ca_cert(&ca_e),
    ).unwrap_err();
    let _ = srv_e.join();
    let _ = std::fs::remove_file(&ca_e);
    assert_eq!(rx_e.load(Ordering::SeqCst), 0);
    assert!(err_e.contains("TLS handshake failed"), "{err_e}");
}

#[test]
fn rejects_bad_urls_does_not_follow_302_and_preserves_loopback_http() {
    for bad in [
        "https://user:pass@localhost:443",
        "https://localhost:443?token=abc",
        "https://localhost:443/a\r\nb",
        "http://paperwork.insightflo.si",
    ] {
        assert!(
            http_request_json(bad, "GET", "/x", None, None, Duration::from_secs(1), &TlsConfig::default()).is_err(),
            "must reject {bad}"
        );
    }

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf);
        let _ = s.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/steal\r\nContent-Length: 0\r\n\r\n");
    });
    let (status, _) = http_request_json(&format!("http://{addr}"), "GET", "/x", None, None, Duration::from_secs(2), &TlsConfig::default()).unwrap();
    srv.join().unwrap();
    assert_eq!(status, 302);

    let err = ClientError::new("err Bearer raw_123 pcp_term_abc pcp_bot_def pwk_ghi");
    assert!(!err.message.contains("raw_123"));
    assert!(!err.message.contains("abc"));
    assert!(!err.message.contains("def"));
    assert!(!err.message.contains("ghi"));
}
