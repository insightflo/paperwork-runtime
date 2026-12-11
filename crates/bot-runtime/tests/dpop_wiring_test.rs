// Portions adapted from get-bb/bb (apps/server/src/services/access/dpop.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! DPoP wiring into pairing, HTTP, and WSS transports (all optional, backward compatible).
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use paperwork_bot_runtime::client::{BackoffConfig, ShutdownSignal};
use paperwork_bot_runtime::dpop_signer::DpopKeyPair;
use paperwork_bot_runtime::endpoint_http::{post_json, post_json_dpop, HttpTransportConfig};
use paperwork_bot_runtime::dpop_signer::normalize_htu;
use paperwork_bot_runtime::endpoint_pairing::{build_pair_dpop, complete_pairing, dpop_key_path, load_or_create_dpop_key};
use paperwork_bot_runtime::endpoint_protocol::PairRequest;
use paperwork_bot_runtime::tls::TlsConfig;
use paperwork_bot_runtime::wss_client::{run_wss_loop_with_dpop, WssClientConfig, WssHandler};
use ring::digest::{digest, SHA256};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::mpsc::channel;
use std::time::Duration;

const TOKEN: &str = "pcp_device_wiring_token";

fn claims(proof: &str) -> serde_json::Value {
    let payload = proof.split('.').nth(1).expect("payload part");
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
}

fn ath(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest(&SHA256, token.as_bytes()).as_ref())
}

fn header<'a>(raw: &'a str, name: &str) -> Option<&'a str> {
    raw.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then_some(v.trim())
    })
}

/// True once the headers plus `Content-Length` body bytes have arrived.
fn request_complete(raw: &[u8]) -> bool {
    let text = String::from_utf8_lossy(raw);
    let Some((head, body)) = text.split_once("\r\n\r\n") else { return false };
    let len = header(head, "content-length").and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
    body.len() >= len
}

/// One-shot loopback HTTP server: replies `{"ok":true}`, returns the raw request.
fn http_server() -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut raw = Vec::new();
        let mut buf = [0u8; 2048];
        while !request_complete(&raw) {
            match stream.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => raw.extend_from_slice(&buf[..n]),
            }
        }
        let body = r#"{"ok":true}"#;
        let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        String::from_utf8_lossy(&raw).into_owned()
    });
    (base, handle)
}

fn config(base: &str, token: Option<&str>) -> HttpTransportConfig {
    HttpTransportConfig { server_url: base.into(), timeout_secs: 5, company_id: None, device_token: token.map(str::to_string) }
}

#[test]
fn http_attaches_dpop_proof_bound_to_method_url_and_token() {
    let (base, server) = http_server();
    let key = DpopKeyPair::generate().unwrap();
    let url = format!("{base}/api/endpoint/sync?q=1");
    let resp = post_json_dpop(&config(&base, Some(TOKEN)), &url, "{\"a\":1}", Some(&key)).expect("request");
    assert_eq!(resp.status, 200);
    let raw = server.join().unwrap();
    let proof = header(&raw, "dpop").expect("DPoP header present");
    let c = claims(proof);
    assert_eq!(c["htm"], "POST");
    assert_eq!(c["htu"], format!("{base}/api/endpoint/sync"));
    assert_eq!(c["ath"], ath(TOKEN).as_str());
    assert_eq!(header(&raw, "authorization"), Some(format!("Bearer {TOKEN}").as_str()));
}

#[test]
fn http_without_key_sends_no_dpop_header() {
    let (base, server) = http_server();
    post_json(&config(&base, Some(TOKEN)), &format!("{base}/x"), "{\"a\":1}").expect("request");
    assert!(header(&server.join().unwrap(), "dpop").is_none());
}

#[test]
fn pairing_binds_jkt_and_persists_key_next_to_credentials() {
    let dir = std::env::temp_dir().join(format!("pw-w17b-pair-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let creds = dir.join("device.json");
    let key = load_or_create_dpop_key(&creds).expect("create key");
    assert!(Path::new(&dpop_key_path(&creds)).exists());
    assert_eq!(load_or_create_dpop_key(&creds).unwrap().jkt(), key.jkt(), "reload keeps the identity");
    let binding = build_pair_dpop(&key, "https://paperwork.example/api/pair?x=1").unwrap();
    assert_eq!(binding.dpop_jkt, key.jkt());
    let c = claims(&binding.dpop_header);
    assert_eq!((c["htm"].as_str(), c["htu"].as_str()), (Some("POST"), Some("https://paperwork.example/api/pair")));
    assert!(c.get("ath").is_none(), "no token exists during pairing");
    let _ = std::fs::remove_dir_all(dir);
}

fn pair_request() -> PairRequest {
    PairRequest { code: "ABC234".into(), os: "linux".into(), arch: "x86_64".into(), detected_clis: vec![] }
}

#[test]
fn complete_pairing_sends_jkt_in_body_and_verifiable_dpop_header() {
    let (base, server) = http_server();
    let dir = std::env::temp_dir().join(format!("pw-w17b-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let key = load_or_create_dpop_key(&dir.join("device.json")).expect("key");
    let url = format!("{base}/api/endpoints/pair");
    let resp = complete_pairing(&config(&base, None), &url, &pair_request(), Some(&key)).expect("pair-complete");
    assert_eq!(resp.status, 200);
    let raw = server.join().unwrap();
    let (_, body) = raw.split_once("\r\n\r\n").expect("body");
    let body: serde_json::Value = serde_json::from_str(body).expect("json body");
    assert_eq!(body["code"], "ABC234");
    let jkt = body["dpopJkt"].as_str().expect("dpopJkt in body");
    assert_eq!((jkt, jkt.len()), (key.jkt().as_str(), 43));
    let proof = header(&raw, "dpop").expect("DPoP header on pair-complete");
    let parts: Vec<&str> = proof.split('.').collect();
    let hdr: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
    let (x, y) = (hdr["jwk"]["x"].as_str().unwrap(), hdr["jwk"]["y"].as_str().unwrap());
    let thumb = format!(r#"{{"crv":"P-256","kty":"EC","x":"{x}","y":"{y}"}}"#);
    assert_eq!(URL_SAFE_NO_PAD.encode(digest(&SHA256, thumb.as_bytes()).as_ref()), jkt, "proof key is the enrolled jkt");
    let mut point = vec![4u8];
    point.extend(URL_SAFE_NO_PAD.decode(x).unwrap());
    point.extend(URL_SAFE_NO_PAD.decode(y).unwrap());
    let sig = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, point)
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
        .expect("signature verifies against the enrolled key");
    let c = claims(proof);
    assert_eq!((c["htm"].as_str(), c["htu"].as_str()), (Some("POST"), Some(url.as_str())));
    assert!(c.get("ath").is_none(), "no token exists during pairing");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn complete_pairing_without_key_keeps_legacy_request() {
    let (base, server) = http_server();
    complete_pairing(&config(&base, None), &format!("{base}/api/endpoints/pair"), &pair_request(), None).unwrap();
    let raw = server.join().unwrap();
    assert!(header(&raw, "dpop").is_none() && !raw.contains("dpopJkt"));
}

#[test]
fn htu_strips_default_ports_only() {
    let n = |u: &str| normalize_htu(u).unwrap();
    assert_eq!(n("https://example.com:443/api"), "https://example.com/api");
    assert_eq!(n("http://example.com:80/api"), "http://example.com/api");
    assert_eq!(n("wss://Example.com:443/ws"), "https://example.com/ws");
    assert_eq!(n("ws://example.com:80/ws?q=1"), "http://example.com/ws");
    assert_eq!(n("https://example.com:8443/api"), "https://example.com:8443/api");
    assert_eq!(n("http://example.com:443/api"), "http://example.com:443/api");
}

struct NoopHandler;
impl WssHandler for NoopHandler {}

#[test]
#[allow(clippy::result_large_err)]
fn wss_upgrade_carries_dpop_proof_for_get_with_normalized_url() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = channel();
    let server = std::thread::spawn(move || {
        let (tcp, _) = listener.accept().unwrap();
        let mut ws = tungstenite::accept_hdr(tcp, |req: &tungstenite::handshake::server::Request, resp| {
            let proof = req.headers().get("dpop").and_then(|v| v.to_str().ok()).map(str::to_string);
            let _ = tx.send(proof);
            Ok(resp)
        })
        .unwrap();
        let _ = ws.close(None);
        let _ = ws.flush();
    });
    let key = DpopKeyPair::generate().unwrap();
    let cfg = WssClientConfig {
        server_url: format!("http://127.0.0.1:{port}"),
        ws_path: "/api/ws".into(),
        bearer_token: TOKEN.into(),
        company_id: None,
        connect_timeout: Duration::from_secs(3),
        heartbeat_interval: Duration::from_secs(30),
        backoff: BackoffConfig { initial_ms: 20, max_ms: 60, multiplier: 2, jitter_percent: 0 },
        tls: TlsConfig::default(),
        max_sessions: Some(1),
    };
    let summary = run_wss_loop_with_dpop(&cfg, &ShutdownSignal::new(), &mut NoopHandler, Some(&key)).expect("loop");
    assert_eq!(summary.connections, 1);
    let proof = rx.recv_timeout(Duration::from_secs(5)).unwrap().expect("DPoP header on upgrade");
    let c = claims(&proof);
    assert_eq!(c["htm"], "GET");
    assert_eq!(c["htu"], format!("http://127.0.0.1:{port}/api/ws"));
    assert_eq!(c["ath"], ath(TOKEN).as_str());
    server.join().unwrap();
}
