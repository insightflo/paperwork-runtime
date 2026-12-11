// Portions adapted from get-bb/bb (apps/server/src/services/access/dpop.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! RFC 9449 DPoP proof signer: ES256 over P-256 (`ring`), RFC 7638 JWK
//! thumbprints, and atomic `0600` PKCS#8 key persistence.
//!
//! The private key never appears in `Debug` output or in error strings.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::digest::{digest, SHA256};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde_json::{json, Value};
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

/// Error for key handling and proof signing; carries no key material.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DpopError(pub String);

impl fmt::Display for DpopError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "dpop error: {}", self.0)
    }
}

impl std::error::Error for DpopError {}

impl From<io::Error> for DpopError {
    fn from(e: io::Error) -> Self {
        Self(format!("io: {e}"))
    }
}

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// A P-256 key pair used to sign DPoP proofs.
pub struct DpopKeyPair {
    pkcs8: Vec<u8>,
    key: EcdsaKeyPair,
}

impl fmt::Debug for DpopKeyPair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DpopKeyPair").field("jkt", &self.jkt()).finish_non_exhaustive()
    }
}

impl Drop for DpopKeyPair {
    fn drop(&mut self) {
        crate::secret_wipe::wipe_vec(&mut self.pkcs8);
    }
}

impl DpopKeyPair {
    /// Generates a fresh P-256 key pair.
    pub fn generate() -> Result<Self, DpopError> {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| DpopError("key generation failed".into()))?;
        Self::from_pkcs8(pkcs8.as_ref().to_vec())
    }

    /// Loads a key pair from PKCS#8 DER bytes.
    pub fn from_pkcs8(pkcs8: Vec<u8>) -> Result<Self, DpopError> {
        let rng = SystemRandom::new();
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8, &rng)
            .map_err(|_| DpopError("invalid PKCS#8 P-256 key".into()))?;
        Ok(Self { pkcs8, key })
    }

    /// Loads the key stored at `path` (raw PKCS#8 DER).
    pub fn load(path: &Path) -> Result<Self, DpopError> {
        Self::from_pkcs8(fs::read(path)?)
    }

    /// Loads the key at `path`, generating and persisting one when absent.
    pub fn load_or_create(path: &Path) -> Result<Self, DpopError> {
        match fs::read(path) {
            Ok(bytes) => Self::from_pkcs8(bytes),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let pair = Self::generate()?;
                pair.save(path)?;
                Ok(pair)
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Atomically persists the key (`tmp` + `sync` + `rename`, `0600` on Unix).
    pub fn save(&self, path: &Path) -> Result<(), DpopError> {
        let parent = path.parent().filter(|p| !p.as_os_str().is_empty());
        let name = path.file_name().and_then(|n| n.to_str());
        let (Some(parent), Some(name)) = (parent, name) else {
            return Err(DpopError("key path needs a parent directory and file name".into()));
        };
        fs::create_dir_all(parent)?;
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let tmp = parent.join(format!(".{name}.{}-{nanos}.tmp", std::process::id()));
        let result = (|| -> Result<(), DpopError> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            opts.mode(0o600);
            let mut file = opts.open(&tmp)?;
            file.write_all(&self.pkcs8)?;
            file.sync_all()?;
            drop(file);
            #[cfg(unix)]
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
            fs::rename(&tmp, path)?;
            if let Ok(dir) = File::open(parent) {
                let _ = dir.sync_all();
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    /// Uncompressed SEC1 public point (`0x04 || x || y`, 65 bytes).
    pub fn public_key_bytes(&self) -> Vec<u8> {
        self.key.public_key().as_ref().to_vec()
    }

    /// Public JWK (`kty`, `crv`, `x`, `y`; base64url without padding).
    pub fn public_jwk(&self) -> Value {
        let point = self.key.public_key().as_ref();
        json!({ "kty": "EC", "crv": "P-256", "x": b64(&point[1..33]), "y": b64(&point[33..65]) })
    }

    /// RFC 7638 SHA-256 JWK thumbprint (43-character base64url).
    pub fn jkt(&self) -> String {
        let jwk = self.public_jwk();
        let canonical = format!(
            "{{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"{}\",\"y\":\"{}\"}}",
            jwk["x"].as_str().unwrap_or_default(),
            jwk["y"].as_str().unwrap_or_default()
        );
        b64(digest(&SHA256, canonical.as_bytes()).as_ref())
    }

    /// Fresh random `jti` (128 bits, base64url).
    pub fn new_jti() -> Result<String, DpopError> {
        let mut bytes = [0u8; 16];
        SystemRandom::new().fill(&mut bytes).map_err(|_| DpopError("rng failure".into()))?;
        Ok(b64(&bytes))
    }

    /// Signs a DPoP proof with the current time and a fresh `jti`.
    pub fn sign_proof_now(
        &self,
        method: &str,
        url: &str,
        access_token: Option<&str>,
    ) -> Result<String, DpopError> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        self.sign_proof(method, url, access_token, now, &Self::new_jti()?)
    }

    /// Emits an RFC 9449 `dpop+jwt` (ES256, raw 64-byte `r||s` signature).
    ///
    /// `ws:`/`wss:` become `http:`/`https:`; query and fragment are stripped
    /// from `htu`; `ath` is the base64url SHA-256 of `access_token`.
    pub fn sign_proof(
        &self,
        method: &str,
        url: &str,
        access_token: Option<&str>,
        now_secs: u64,
        jti: &str,
    ) -> Result<String, DpopError> {
        let header = json!({ "typ": "dpop+jwt", "alg": "ES256", "jwk": self.public_jwk() });
        let mut payload = json!({
            "jti": jti,
            "htm": method.to_ascii_uppercase(),
            "htu": normalize_htu(url)?,
            "iat": now_secs,
        });
        if let Some(token) = access_token {
            payload["ath"] = Value::String(b64(digest(&SHA256, token.as_bytes()).as_ref()));
        }
        let signing_input = format!("{}.{}", b64(header.to_string().as_bytes()), b64(payload.to_string().as_bytes()));
        let sig = self
            .key
            .sign(&SystemRandom::new(), signing_input.as_bytes())
            .map_err(|_| DpopError("signing failed".into()))?;
        Ok(format!("{signing_input}.{}", b64(sig.as_ref())))
    }
}

/// Maps `ws`/`wss` to `http`/`https`, lowercases scheme and authority, strips
/// default ports (`:443` for https/wss, `:80` for http/ws), query and fragment
/// (matching WHATWG `new URL()` normalization).
pub fn normalize_htu(url: &str) -> Result<String, DpopError> {
    let (scheme, rest) = url.split_once("://").ok_or_else(|| DpopError("url must include a scheme".into()))?;
    let scheme = match scheme.to_ascii_lowercase().as_str() {
        "http" | "ws" => "http",
        "https" | "wss" => "https",
        _ => return Err(DpopError("unsupported url scheme".into())),
    };
    let rest = rest.split(['?', '#']).next().unwrap_or_default();
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    if authority.is_empty() || authority.contains('@') {
        return Err(DpopError("url authority is empty or has userinfo".into()));
    }
    let authority = authority.to_ascii_lowercase();
    let default_port = if scheme == "https" { ":443" } else { ":80" };
    let authority = authority.strip_suffix(default_port).unwrap_or(&authority);
    Ok(format!("{scheme}://{authority}{path}"))
}
