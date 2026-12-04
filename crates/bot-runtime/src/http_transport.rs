//! Unified HTTP/1.1 + HTTPS/TLS transport with bounded reads, chunked decoding, and no redirects.

use crate::tls::{connect_tls, TlsConfig};
use crate::token::redact_secrets;
use std::env;
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

pub const ENV_ALLOW_REMOTE_HTTP: &str = "PAPERWORK_BOT_ALLOW_REMOTE_HTTP";
pub const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const LOOPBACK_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "::1"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedServerUrl {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub base_path: String,
}

impl ParsedServerUrl {
    pub fn is_https(&self) -> bool {
        self.scheme == "https"
    }

    pub fn format_host_header(&self) -> String {
        let default_port = if self.is_https() { 443 } else { 80 };
        if self.port == default_port {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    LOOPBACK_HOSTS.iter().any(|lb| lb.eq_ignore_ascii_case(host))
}

pub fn remote_plain_http_allowed() -> bool {
    env::var(ENV_ALLOW_REMOTE_HTTP).map(|v| v.trim() == "1").unwrap_or(false)
}

pub fn parse_server_url(base_url: &str) -> Result<ParsedServerUrl, String> {
    parse_server_url_with_policy(base_url, remote_plain_http_allowed())
}

pub fn parse_server_url_with_policy(
    base_url: &str,
    allow_remote_http: bool,
) -> Result<ParsedServerUrl, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
        || trimmed.contains('\\')
        || trimmed.contains('@')
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return Err("server URL contains invalid whitespace, control, userinfo, or query/fragment characters".into());
    }

    let (scheme, default_port, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https".to_string(), 443, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http".to_string(), 80, r)
    } else {
        return Err("server URL must start with https:// or http://".into());
    };

    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], rest[idx..].to_string()),
        None => (rest, String::new()),
    };
    if authority.is_empty() {
        return Err("server URL is missing host".into());
    }

    let (host, port) = parse_authority(authority, default_port)?;
    if host.is_empty() {
        return Err("server URL host is empty".into());
    }
    if scheme == "http" && !is_loopback_host(&host) && !allow_remote_http {
        return Err(format!(
            "refusing plain http:// to non-loopback host '{host}'; use https:// or set {ENV_ALLOW_REMOTE_HTTP}=1 to opt in"
        ));
    }

    Ok(ParsedServerUrl { scheme, host, port, base_path })
}

fn parse_authority(authority: &str, default_port: u16) -> Result<(String, u16), String> {
    if let Some(stripped) = authority.strip_prefix('[') {
        let end = stripped.find(']').ok_or_else(|| "malformed IPv6 host in server URL".to_string())?;
        let host = stripped[..end].to_string();
        let after = &stripped[end + 1..];
        let port = if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>().map_err(|_| "invalid port in server URL".to_string())?
        } else if after.is_empty() {
            default_port
        } else {
            return Err("malformed authority in server URL".into());
        };
        return Ok((host, port));
    }
    if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p.parse::<u16>().map_err(|_| "invalid port in server URL".to_string())?;
        return Ok((h.to_string(), port));
    }
    Ok((authority.to_string(), default_port))
}

pub fn validate_request_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || !path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("invalid HTTP request path".into());
    }
    Ok(())
}

fn connect_plain_tcp(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addr = (host, port)
        .to_socket_addrs()
        .map_err(|e| redact_secrets(&format!("DNS resolution failed: {e}")))?
        .next()
        .ok_or_else(|| "could not resolve server address".to_string())?;
    let stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| redact_secrets(&format!("TCP connect failed: {e}")))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    Ok(stream)
}

fn read_bounded<R: Read>(reader: &mut R, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len().saturating_add(n) > max_bytes {
                    return Err(format!("HTTP response exceeded {} byte limit", max_bytes));
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(redact_secrets(&format!("HTTP read failed: {e}"))),
        }
    }
    Ok(out)
}

fn send_and_read<S: Read + Write>(stream: &mut S, request_buf: &[u8]) -> Result<Vec<u8>, String> {
    stream
        .write_all(request_buf)
        .and_then(|_| stream.flush())
        .map_err(|e| redact_secrets(&format!("HTTP write failed: {e}")))?;
    read_bounded(stream, MAX_HTTP_RESPONSE_BYTES)
}

/// Performs a synchronous HTTP/1.1 or HTTPS/TLS request (no redirect following, 4 MiB cap).
pub fn http_request_json(
    base_url: &str,
    method: &str,
    path: &str,
    bearer_token: Option<&str>,
    body_bytes: Option<&[u8]>,
    timeout: Duration,
    tls: &TlsConfig,
) -> Result<(u16, String), String> {
    let parsed = parse_server_url(base_url)?;
    validate_request_path(path)?;
    let full_path = format!("{}{}", parsed.base_path, path);
    let host_header = parsed.format_host_header();

    let auth_header = match bearer_token.map(str::trim).filter(|t| !t.is_empty()) {
        Some(tok) => {
            if tok.chars().any(|c| c.is_whitespace() || c.is_control()) {
                return Err("invalid bearer token format".into());
            }
            format!("Authorization: Bearer {tok}\r\n")
        }
        None => String::new(),
    };

    let mut request_buf = if let Some(body) = body_bytes {
        format!(
            "{method} {full_path} HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/json\r\nAccept: application/json\r\n{auth_header}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes()
    } else {
        format!(
            "{method} {full_path} HTTP/1.1\r\nHost: {host_header}\r\nAccept: application/json\r\n{auth_header}Connection: close\r\n\r\n"
        )
        .into_bytes()
    };
    if let Some(body) = body_bytes {
        request_buf.extend_from_slice(body);
    }

    let raw_response = if parsed.is_https() {
        let mut stream = connect_tls(&parsed.host, parsed.port, timeout, tls)?;
        send_and_read(&mut stream, &request_buf)?
    } else {
        let mut stream = connect_plain_tcp(&parsed.host, parsed.port, timeout)?;
        send_and_read(&mut stream, &request_buf)?
    };

    parse_http_response_bytes(&raw_response)
}

pub fn parse_http_response_bytes(raw: &[u8]) -> Result<(u16, String), String> {
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "malformed HTTP response: missing header terminator".to_string())?;
    let header_str = std::str::from_utf8(&raw[..sep])
        .map_err(|_| "malformed HTTP response headers".to_string())?;
    let mut lines = header_str.lines();
    let status_line = lines.next().ok_or_else(|| "empty HTTP status line".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "invalid HTTP status code".to_string())?;

    let is_chunked = lines.any(|line| {
        line.split_once(':').is_some_and(|(k, v)| {
            k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
        })
    });

    let body_slice = &raw[sep + 4..];
    let body_bytes = if is_chunked {
        decode_chunked_body(body_slice)?
    } else {
        body_slice.to_vec()
    };
    Ok((status, String::from_utf8_lossy(&body_bytes).into_owned()))
}

fn decode_chunked_body(mut input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let line_end = input
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "malformed chunked HTTP response: missing size CRLF".to_string())?;
        let size_line = std::str::from_utf8(&input[..line_end])
            .map_err(|_| "malformed chunked size header".to_string())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(hex_part, 16)
            .map_err(|_| "invalid chunked HTTP chunk size".to_string())?;
        input = &input[line_end + 2..];
        if chunk_len == 0 {
            break;
        }
        if input.len() < chunk_len + 2 || &input[chunk_len..chunk_len + 2] != b"\r\n" {
            return Err("truncated or malformed chunked HTTP body".into());
        }
        out.extend_from_slice(&input[..chunk_len]);
        input = &input[chunk_len + 2..];
    }
    Ok(out)
}
