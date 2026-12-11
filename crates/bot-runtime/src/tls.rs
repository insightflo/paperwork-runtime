//! Pure-Rust TLS 1.2+ configuration and verified connection helper (`rustls`).
//!
//! Security invariants:
//! - Enforces TLS 1.2 and 1.3 with full WebPKI + OS root certificate and SNI/SAN hostname checks.
//! - Provides ZERO skip-verify flags, fields, or environment overrides.
//! - Supports optional additive custom CA PEM files via `PAPERWORK_BOT_CA_CERT` (fail-closed).

use crate::tls_root_guard::{filter_and_audit_roots, RootOrigin};
use crate::token::redact_secrets;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use std::env;
use std::fs;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const ENV_CA_CERT: &str = "PAPERWORK_BOT_CA_CERT";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TlsConfig {
    pub ca_cert_path: Option<PathBuf>,
}

impl TlsConfig {
    pub fn from_env() -> Self {
        let ca_cert_path = env::var_os(ENV_CA_CERT)
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty());
        Self { ca_cert_path }
    }

    pub fn with_ca_cert(path: impl Into<PathBuf>) -> Self {
        Self {
            ca_cert_path: Some(path.into()),
        }
    }
}

fn load_custom_ca_certs(path: &Path, store: &mut RootCertStore) -> Result<usize, String> {
    let pem_bytes = fs::read(path).map_err(|e| {
        redact_secrets(&format!(
            "failed to read {ENV_CA_CERT} '{}': {e}",
            path.display()
        ))
    })?;
    let mut parsed_certs = Vec::new();
    for item in CertificateDer::pem_slice_iter(&pem_bytes) {
        let cert = item.map_err(|e| {
            redact_secrets(&format!(
                "invalid PEM certificate in {ENV_CA_CERT} '{}': {e}",
                path.display()
            ))
        })?;
        parsed_certs.push(cert);
    }
    if parsed_certs.is_empty() {
        return Err(format!(
            "{ENV_CA_CERT} '{}' contained 0 valid PEM certificates",
            path.display()
        ));
    }
    // A compromised or unparseable custom CA is a hard failure, never silently dropped.
    let parsed_certs = filter_and_audit_roots(parsed_certs, RootOrigin::Custom)?;
    let (added, ignored) = store.add_parsable_certificates(parsed_certs);
    if added == 0 {
        return Err(format!(
            "{ENV_CA_CERT} '{}' yielded 0 usable CA certificates ({ignored} rejected)",
            path.display()
        ));
    }
    Ok(added)
}

/// Builds a strict TLS 1.2+ `rustls::ClientConfig` backed by OS native roots + Mozilla fallback,
/// plus an optional additive custom CA PEM file (`PAPERWORK_BOT_CA_CERT`).
pub fn build_client_config(tls: &TlsConfig) -> Result<Arc<ClientConfig>, String> {
    let mut root_store = RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    let native = rustls_native_certs::load_native_certs();
    if !native.certs.is_empty() {
        let usable = filter_and_audit_roots(native.certs, RootOrigin::Native)?;
        root_store.add_parsable_certificates(usable);
    }

    if let Some(ca_path) = tls.ca_cert_path.as_deref() {
        load_custom_ca_certs(ca_path, &mut root_store)?;
    }

    // Explicitly use the pure-Rust `ring` provider so callers never depend on global provider installation.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS12, &rustls::version::TLS13])
        .map_err(|e| redact_secrets(&format!("TLS protocol setup failed: {e}")))?
        .with_root_certificates(root_store)
        .with_no_client_auth();

    Ok(Arc::new(config))
}

/// Resolves `(host, port)` and tries each socket address with `timeout` (handles dual-stack `localhost`).
pub(crate) fn connect_tcp_with_timeout(
    host: &str,
    port: u16,
    timeout: Duration,
) -> Result<TcpStream, String> {
    let addrs: Vec<_> = (host, port)
        .to_socket_addrs()
        .map_err(|e| redact_secrets(&format!("DNS resolution failed: {e}")))?
        .collect();
    if addrs.is_empty() {
        return Err("could not resolve server address".to_string());
    }
    let mut last_err = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(tcp) => {
                let _ = tcp.set_read_timeout(Some(timeout));
                let _ = tcp.set_write_timeout(Some(timeout));
                return Ok(tcp);
            }
            Err(e) => last_err = Some(e),
        }
    }
    Err(redact_secrets(&format!(
        "TCP connect failed: {}",
        last_err.map_or_else(|| "unknown error".to_string(), |e| e.to_string())
    )))
}

/// Opens a TCP socket with timeouts and completes a verified TLS 1.2+ handshake before returning.
pub fn connect_tls(
    host: &str,
    port: u16,
    timeout: Duration,
    tls: &TlsConfig,
) -> Result<StreamOwned<ClientConnection, TcpStream>, String> {
    let config = build_client_config(tls)?;
    let server_name = ServerName::try_from(host.to_string())
        .map_err(|_| redact_secrets(&format!("invalid TLS server name '{host}'")))?;
    let tcp = connect_tcp_with_timeout(host, port, timeout)?;

    let conn = ClientConnection::new(config, server_name)
        .map_err(|e| redact_secrets(&format!("TLS client init failed: {e}")))?;
    let mut stream = StreamOwned::new(conn, tcp);
    while stream.conn.is_handshaking() {
        stream
            .conn
            .complete_io(&mut stream.sock)
            .map_err(|e| redact_secrets(&format!("TLS handshake failed: {e}")))?;
    }
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_ca_missing_or_empty_fails_closed() {
        let missing = TlsConfig::with_ca_cert("/nonexistent/paperwork-missing-ca.pem");
        assert!(build_client_config(&missing).is_err());

        let tmp = std::env::temp_dir().join(format!("pwork-empty-ca-{}.pem", std::process::id()));
        fs::write(&tmp, "not a pem certificate").expect("write empty ca");
        let err = build_client_config(&TlsConfig::with_ca_cert(&tmp)).unwrap_err();
        let _ = fs::remove_file(&tmp);
        assert!(err.contains("0 valid PEM"), "{err}");
    }

    #[test]
    fn default_tls_config_builds_cleanly() {
        let cfg = build_client_config(&TlsConfig::default()).expect("default roots build");
        assert!(cfg.alpn_protocols.is_empty());
    }
}
