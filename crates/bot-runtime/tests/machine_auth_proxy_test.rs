// Portions adapted from get-bb/bb (apps/host-daemon/src/machine-auth-proxy.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! Loopback integration tests for the machine-auth proxy against a mock upstream.
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use paperwork_bot_runtime::dpop_signer::DpopKeyPair;
use paperwork_bot_runtime::machine_auth_proxy::{MachineAuthProxy, MachineAuthProxyConfig};
use paperwork_bot_runtime::tls::TlsConfig;
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

const TOKEN: &str = "pcp_super_secret_bearer_token_value";

/// One-shot upstream: replies 200 and reports the raw request it received.
fn mock_upstream() -> (String, Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let Ok((mut stream, _)) = listener.accept() else { return };
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut raw = Vec::new();
        let mut buf = [0u8; 2048];
        while !raw.windows(4).any(|w| w == b"\r\n\r\n") {
            match stream.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => raw.extend_from_slice(&buf[..n]),
            }
        }
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        let _ = tx.send(String::from_utf8_lossy(&raw).into_owned());
    });
    (url, rx)
}

fn start_proxy(upstream: &str, prefix: Option<&str>, dpop: Option<DpopKeyPair>) -> MachineAuthProxy {
    let cfg = MachineAuthProxyConfig {
        upstream_url: upstream.to_string(),
        bearer_token: TOKEN.to_string(),
        allowed_path_prefix: prefix.map(str::to_string),
        tls: TlsConfig::default(),
        timeout: Duration::from_secs(5),
    };
    MachineAuthProxy::start(cfg, dpop).expect("start proxy")
}

fn send(proxy: &MachineAuthProxy, host: Option<&str>, path: &str, extra: &str) -> String {
    let port = proxy.local_addr().port();
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let host = host.map_or_else(|| format!("127.0.0.1:{port}"), str::to_string);
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {host}\r\n{extra}Connection: close\r\n\r\n").unwrap();
    let mut out = String::new();
    let _ = stream.read_to_string(&mut out);
    out
}

fn header_value(raw: &str, name: &str) -> Option<String> {
    raw.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
    })
}

#[test]
fn valid_request_gets_bearer_and_verifiable_dpop_proof() {
    let (upstream, seen) = mock_upstream();
    let pair = DpopKeyPair::generate().unwrap();
    let public = pair.public_key_bytes();
    let proxy = start_proxy(&upstream, Some("/api"), Some(pair));
    let response = send(&proxy, None, "/api/things?x=1", "Authorization: Bearer client-supplied\r\nDPoP: forged\r\n");
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    let raw = seen.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(header_value(&raw, "authorization").as_deref(), Some(format!("Bearer {TOKEN}").as_str()));
    assert!(!raw.contains("client-supplied") && !raw.contains("forged"));
    let proof = header_value(&raw, "dpop").expect("DPoP header injected");
    let parts: Vec<&str> = proof.split('.').collect();
    let sig = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public)
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
        .expect("proof signature verifies");
    let payload: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(payload["htm"], "GET");
    assert_eq!(payload["htu"], format!("{upstream}/api/things"));
    proxy.shutdown();
}

#[test]
fn mismatched_host_is_forbidden_without_upstream_contact() {
    let (upstream, seen) = mock_upstream();
    let proxy = start_proxy(&upstream, None, None);
    for host in ["evil.example", "localhost", "127.0.0.1:1"] {
        let response = send(&proxy, Some(host), "/x", "");
        assert!(response.starts_with("HTTP/1.1 403"), "host {host}: {response}");
    }
    assert!(seen.recv_timeout(Duration::from_millis(300)).is_err(), "upstream must not be contacted");
    proxy.shutdown();
}

#[test]
fn browser_headers_and_disallowed_paths_are_forbidden() {
    let (upstream, seen) = mock_upstream();
    let proxy = start_proxy(&upstream, Some("/api"), None);
    for extra in ["Origin: http://evil.example\r\n", "Sec-Fetch-Site: cross-site\r\n"] {
        assert!(send(&proxy, None, "/api/x", extra).starts_with("HTTP/1.1 403"));
    }
    assert!(send(&proxy, None, "/admin", "").starts_with("HTTP/1.1 403"));
    assert!(send(&proxy, None, "/apix", "").starts_with("HTTP/1.1 403"));
    assert!(send(&proxy, None, "/api/../admin", "").starts_with("HTTP/1.1 400"));
    assert!(seen.recv_timeout(Duration::from_millis(300)).is_err());
    proxy.shutdown();
}

#[test]
fn debug_and_error_output_never_contain_token_or_proof() {
    let cfg = MachineAuthProxyConfig {
        upstream_url: "http://127.0.0.1:1".into(),
        bearer_token: TOKEN.into(),
        allowed_path_prefix: None,
        tls: TlsConfig::default(),
        timeout: Duration::from_millis(500),
    };
    assert!(!format!("{cfg:?}").contains(TOKEN));
    let proxy = MachineAuthProxy::start(cfg, Some(DpopKeyPair::generate().unwrap())).unwrap();
    let response = send(&proxy, None, "/x", "");
    assert!(response.starts_with("HTTP/1.1 502"), "{response}");
    assert!(!response.contains(TOKEN) && !response.contains("eyJ"));
    assert!(!format!("{proxy:?}").contains(TOKEN));
    let bad = MachineAuthProxyConfig {
        upstream_url: "http://127.0.0.1:1".into(),
        bearer_token: format!("{TOKEN} spaced"),
        allowed_path_prefix: None,
        tls: TlsConfig::default(),
        timeout: Duration::from_secs(1),
    };
    let err = MachineAuthProxy::start(bad, None).unwrap_err();
    assert!(!err.contains(TOKEN));
    proxy.shutdown();
}
