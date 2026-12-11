// Portions adapted from get-bb/bb (apps/host-daemon/src/machine-auth-proxy.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! Loopback machine-auth proxy: local tools talk plain HTTP to `127.0.0.1:<port>`;
//! the proxy injects `Authorization: Bearer` and a fresh `DPoP` proof and
//! forwards upstream. The bearer token and proof are never logged or echoed.
//!
//! Rejected with 403: any `Origin`/`Sec-Fetch-Site` header (browser CSRF), a
//! `Host` other than `127.0.0.1:<bound port>` (DNS rebinding), and paths
//! outside the optional allowed prefix.

use crate::dpop_signer::{normalize_htu, DpopKeyPair};
use crate::http_transport::{parse_server_url, validate_request_path};
use crate::tls::{connect_tcp_with_timeout, connect_tls, TlsConfig};
use std::fmt;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
/// Headers never forwarded: hop-by-hop, framing, and auth headers the proxy owns.
const STRIPPED: [&str; 10] = [
    "host", "authorization", "dpop", "connection", "content-length", "transfer-encoding", "keep-alive", "proxy-authorization", "te", "upgrade",
];

/// Upstream target plus the secret the proxy injects.
#[derive(Clone)]
pub struct MachineAuthProxyConfig {
    pub upstream_url: String,
    pub bearer_token: String,
    pub allowed_path_prefix: Option<String>,
    pub tls: TlsConfig,
    pub timeout: Duration,
}

impl fmt::Debug for MachineAuthProxyConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MachineAuthProxyConfig")
            .field("upstream_url", &self.upstream_url)
            .field("bearer_token", &"<redacted>")
            .field("allowed_path_prefix", &self.allowed_path_prefix)
            .finish_non_exhaustive()
    }
}

struct Shared {
    cfg: MachineAuthProxyConfig,
    dpop: Option<DpopKeyPair>,
    port: u16,
}

/// Running proxy; dropping or calling [`MachineAuthProxy::shutdown`] stops it.
pub struct MachineAuthProxy {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl fmt::Debug for MachineAuthProxy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MachineAuthProxy").field("addr", &self.addr).finish()
    }
}

impl MachineAuthProxy {
    /// Binds `127.0.0.1:0` and serves until shutdown.
    pub fn start(cfg: MachineAuthProxyConfig, dpop: Option<DpopKeyPair>) -> Result<Self, String> {
        parse_server_url(&cfg.upstream_url)?;
        if cfg.bearer_token.trim().is_empty() || cfg.bearer_token.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("invalid bearer token for machine auth proxy".into());
        }
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("loopback bind failed: {e}"))?;
        listener.set_nonblocking(true).map_err(|e| format!("listener setup failed: {e}"))?;
        let addr = listener.local_addr().map_err(|e| format!("local addr failed: {e}"))?;
        let shared = Arc::new(Shared { cfg, dpop, port: addr.port() });
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            while !flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let shared = Arc::clone(&shared);
                        thread::spawn(move || handle_connection(stream, &shared));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(10)),
                }
            }
        });
        Ok(Self { addr, stop, handle: Some(handle) })
    }

    pub fn local_addr(&self) -> SocketAddr { self.addr }

    /// Base URL local tools should use.
    pub fn local_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
    }

    /// Signals the accept loop to stop and joins its thread before returning
    /// (shares [`MachineAuthProxy::stop_and_join`] with `Drop`; idempotent).
    pub fn shutdown(mut self) {
        self.stop_and_join();
    }

    fn stop_and_join(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for MachineAuthProxy {
    fn drop(&mut self) {
        self.stop_and_join();
    }
}

struct Request {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn reject(stream: &mut TcpStream, status: u16) {
    let text = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        413 => "Payload Too Large",
        _ => "Bad Gateway",
    };
    let _ = write!(stream, "HTTP/1.1 {status} {text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

fn read_request(stream: &mut TcpStream) -> Result<Request, u16> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return Err(400);
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err(400),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let head = std::str::from_utf8(&buf[..head_end]).map_err(|_| 400u16)?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (Some(method), Some(target), Some(version)) = (first.next(), first.next(), first.next()) else {
        return Err(400);
    };
    if !version.starts_with("HTTP/1.") || method.is_empty() || !method.chars().all(|c| c.is_ascii_uppercase()) {
        return Err(400);
    }
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())))
        .collect();
    let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    if header("transfer-encoding").is_some() {
        return Err(400);
    }
    let want = header("content-length").map_or(Ok(0), |v| v.parse::<usize>().map_err(|_| 400u16))?;
    if want > MAX_BODY_BYTES {
        return Err(413);
    }
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < want {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err(400),
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    body.truncate(want);
    Ok(Request { method: method.into(), target: target.into(), headers, body })
}

/// Validation shared by every request, before any upstream contact.
fn authorize(req: &Request, shared: &Shared) -> Result<(), u16> {
    let has = |name: &str| req.headers.iter().any(|(k, _)| k == name);
    if has("origin") || has("sec-fetch-site") {
        return Err(403);
    }
    let host = req.headers.iter().find(|(k, _)| k == "host").map(|(_, v)| v.as_str());
    if host != Some(format!("127.0.0.1:{}", shared.port).as_str()) {
        return Err(403);
    }
    if req.target.starts_with("//") || validate_request_path(&req.target).is_err() {
        return Err(400);
    }
    let path = req.target.split(['?', '#']).next().unwrap_or_default();
    if path.split('/').any(|seg| seg == "..") { return Err(400); }
    if let Some(prefix) = shared.cfg.allowed_path_prefix.as_deref() {
        let boundary = path.strip_prefix(prefix).is_some_and(|t| prefix.ends_with('/') || t.is_empty() || t.starts_with('/'));
        if !boundary {
            return Err(403);
        }
    }
    Ok(())
}

/// Writes the request, then reads the (size-capped) `Connection: close` response.
fn exchange<S: Read + Write>(stream: &mut S, raw: &[u8]) -> Result<Vec<u8>, String> {
    stream.write_all(raw).map_err(|_| "upstream i/o failed".to_string())?;
    let mut response = Vec::new();
    let _ = Read::by_ref(stream).take(MAX_RESPONSE_BYTES).read_to_end(&mut response);
    Ok(response)
}

fn forward(req: &Request, shared: &Shared) -> Result<Vec<u8>, String> {
    let cfg = &shared.cfg;
    let parsed = parse_server_url(&cfg.upstream_url)?;
    let full_path = format!("{}{}", parsed.base_path, req.target);
    let token = cfg.bearer_token.as_str();
    let mut out = format!("{} {full_path} HTTP/1.1\r\nHost: {}\r\n", req.method, parsed.format_host_header());
    for (name, value) in req.headers.iter().filter(|(k, _)| !STRIPPED.contains(&k.as_str())) {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str(&format!("Authorization: Bearer {token}\r\n"));
    if let Some(dpop) = &shared.dpop {
        let htu = normalize_htu(&format!("{}://{}{full_path}", parsed.scheme, parsed.format_host_header()))
            .map_err(|e| e.to_string())?;
        let proof = dpop.sign_proof_now(&req.method, &htu, Some(token)).map_err(|e| e.to_string())?;
        out.push_str(&format!("DPoP: {proof}\r\n"));
    }
    out.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", req.body.len()));
    let mut raw = out.into_bytes();
    raw.extend_from_slice(&req.body);
    let response = if parsed.is_https() {
        exchange(&mut connect_tls(&parsed.host, parsed.port, cfg.timeout, &cfg.tls)?, &raw)?
    } else {
        exchange(&mut connect_tcp_with_timeout(&parsed.host, parsed.port, cfg.timeout)?, &raw)?
    };
    if response.is_empty() { Err("upstream returned no data".into()) } else { Ok(response) }
}

fn handle_connection(mut stream: TcpStream, shared: &Shared) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let req = match read_request(&mut stream) {
        Ok(req) => req,
        Err(status) => return reject(&mut stream, status),
    };
    if let Err(status) = authorize(&req, shared) {
        return reject(&mut stream, status);
    }
    match forward(&req, shared) {
        Ok(bytes) => {
            let _ = stream.write_all(&bytes);
        }
        Err(_) => reject(&mut stream, 502),
    }
    let _ = stream.shutdown(Shutdown::Both);
}
