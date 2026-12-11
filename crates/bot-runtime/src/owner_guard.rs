// Portions adapted from facebookincubator/muse-gadget-sdk (linux/src/musegadget/config.py & link_client.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Owner-boundary `pairing_id` epoch and crash-safe re-pairing for personal
//! endpoint state directories (upstream `owner_guard`).
//!
//! A state directory is "owned" only when this module initialized it (marker
//! `.paperwork-state`); arbitrary `--cred` directories are never swept.

use crate::endpoint_pairing::{read_credentials, DeviceCredential};
use ring::rand::{SecureRandom, SystemRandom};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

const MARKER_FILE: &str = ".paperwork-state";
const OWNER_LOCK_FILE: &str = ".owner.lock";
const AUDIT_ACTIVE: &str = "audit.jsonl";
const AUDIT_ARCHIVE_DIR: &str = "audit-archive";
const CREDENTIALS_NEXT: &str = ".credentials.next";
const DEVICE_TOKEN_NEXT: &str = ".device.token.next";
const TOKEN_FILE: &str = "device.token";

fn unix_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn set_private(path: &Path) {
    #[cfg(unix)]
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    #[cfg(not(unix))]
    let _ = path;
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut file = opts.open(path).map_err(|e| format!("cannot write {}: {e}", path.to_string_lossy()))?;
    file.write_all(bytes).map_err(|e| format!("cannot write {}: {e}", path.to_string_lossy()))?;
    file.sync_all().map_err(|e| format!("cannot sync {}: {e}", path.to_string_lossy()))?;
    set_private(path);
    Ok(())
}

/// Cross-process owner lock over `<state_dir>/.owner.lock` (held until drop).
pub struct OwnerLock {
    file: Option<File>,
    path: PathBuf,
}

impl OwnerLock {
    /// Acquires an exclusive lock, creating the state directory when missing.
    pub fn acquire(state_dir: &Path) -> Result<Self, String> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        builder.mode(0o700);
        builder.create(state_dir).map_err(|e| format!("cannot create state dir: {e}"))?;
        let lock_path = state_dir.join(OWNER_LOCK_FILE);
        let mut opts = OpenOptions::new();
        opts.write(true).create(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let file = opts.open(&lock_path).map_err(|e| format!("cannot open owner lock: {e}"))?;
        file.lock().map_err(|e| format!("cannot lock owner lock: {e}"))?;
        set_private(&lock_path);
        Ok(Self { file: Some(file), path: lock_path })
    }
}

impl Drop for OwnerLock {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
        }
        let _ = &self.path;
    }
}

/// `true` only when `state_dir` was initialized by `owner_guard`.
pub fn is_owned_state_dir(state_dir: &Path) -> bool {
    state_dir.join(MARKER_FILE).is_file()
}

fn ensure_owned_state_dir(state_dir: &Path) -> Result<(), String> {
    let marker = state_dir.join(MARKER_FILE);
    if !marker.is_file() {
        write_private(&marker, b"paperwork\n")?;
    }
    Ok(())
}

/// Stable owner identity: explicit `pairing_id` when present, otherwise a
/// panic-free legacy fallback derived from `token_hash`.
pub fn pairing_owner(cred: &DeviceCredential) -> String {
    if let Some(id) = cred.pairing_id.as_deref().filter(|id| !id.is_empty()) {
        return id.to_string();
    }
    let prefix = cred.token_hash.get(..32).unwrap_or(cred.token_hash.as_str());
    format!("legacy-hash-{}", prefix)
}

fn prior_owner(cred_path: &Path) -> String {
    read_credentials(cred_path).ok().flatten().map(|c| pairing_owner(&c)).unwrap_or_else(|| "unpaired".into())
}

fn archive_audit(state_dir: &Path, prior_owner: &str) -> Result<(), String> {
    let archive_dir = state_dir.join(AUDIT_ARCHIVE_DIR);
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&archive_dir).map_err(|e| format!("cannot create audit archive: {e}"))?;
    let short: String = prior_owner.chars().take(12).collect();
    for (name, tag) in [(AUDIT_ACTIVE, ""), (&format!("{AUDIT_ACTIVE}.1"), "-rotated")] {
        let active = state_dir.join(name);
        if active.is_file() {
            let dest = archive_dir.join(format!("{short}-{}{tag}.jsonl", unix_ms()));
            fs::rename(&active, &dest).map_err(|e| format!("cannot archive audit: {e}"))?;
            set_private(&dest);
        }
    }
    // Fresh chain for the new owner.
    let fresh = state_dir.join(AUDIT_ACTIVE);
    if !fresh.exists() {
        write_private(&fresh, b"")?;
    }
    Ok(())
}

fn scrub_owner_transients(state_dir: &Path) {
    let scrub = |name: String| {
        let path = state_dir.join(&name);
        if path.is_file() || path.is_dir() {
            let _ = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        }
    };
    if let Ok(entries) = fs::read_dir(state_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("outbox")
                || name == "error_report.json"
                || name.ends_with(".tmp")
                || (name.ends_with(".next") && name != CREDENTIALS_NEXT && name != DEVICE_TOKEN_NEXT)
            {
                scrub(name);
            }
        }
    }
}

fn mint_pairing_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    SystemRandom::new().fill(&mut bytes).map_err(|_| "rng failure".to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Crash-safe owner commit: writes `.next` staging files, archives the prior
/// owner's audit chain, scrubs transient files (owned dirs only), then
/// atomically renames. Rolls back staging files on rename failure.
pub fn commit_new_pairing(
    cred_path: &Path,
    token_path: &Path,
    credential_bytes: &[u8],
    token_bytes: &[u8],
) -> Result<String, String> {
    let state_dir = cred_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let _lock = OwnerLock::acquire(state_dir)?;
    let prior_owned = is_owned_state_dir(state_dir);
    let prior = prior_owner(cred_path);
    let pairing_id = mint_pairing_id()?;
    // The pairing epoch id is persisted inside the credential JSON so later
    // `pairing_is` / `pairing_owner` reads stay self-contained.
    let mut payload = credential_bytes.to_vec();
    if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(credential_bytes) {
        value["pairingId"] = serde_json::Value::String(pairing_id.clone());
        payload = serde_json::to_vec(&value).map_err(|e| format!("cannot serialize credential: {e}"))?;
    }
    let cred_next = state_dir.join(CREDENTIALS_NEXT);
    let token_next = state_dir.join(DEVICE_TOKEN_NEXT);
    write_private(&cred_next, &payload)?;
    if let Err(e) = write_private(&token_next, token_bytes) {
        let _ = fs::remove_file(&cred_next);
        return Err(e);
    }
    if prior_owned {
        archive_audit(state_dir, &prior)?;
        scrub_owner_transients(state_dir);
    }
    ensure_owned_state_dir(state_dir)?;
    let token_dest = token_path.to_path_buf();
    if let Some(parent) = token_dest.parent().filter(|p| !p.as_os_str().is_empty()) {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        builder.mode(0o700);
        builder.create(parent).map_err(|e| format!("cannot create token dir: {e}"))?;
    }
    if let Err(e) = fs::rename(&cred_next, cred_path) {
        let _ = fs::remove_file(&cred_next);
        let _ = fs::remove_file(&token_next);
        return Err(format!("cannot commit credentials: {e}"));
    }
    if let Err(e) = fs::rename(&token_next, &token_dest) {
        // Roll back the already-moved credentials so no half-paired state remains.
        let _ = fs::remove_file(cred_path);
        let _ = fs::remove_file(&token_next);
        return Err(format!("cannot commit device token: {e}"));
    }
    set_private(cred_path);
    set_private(&token_dest);
    Ok(pairing_id)
}

/// Removes the current owner's files when `expected_pairing_id` still matches
/// the stored credential (CAS); token and credentials are deleted last.
pub fn forget_owner(cred_path: &Path, expected_pairing_id: &str) -> Result<(), String> {
    let state_dir = cred_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let _lock = OwnerLock::acquire(state_dir)?;
    if !pairing_is(cred_path, expected_pairing_id) {
        return Err("pairing id mismatch; refusing to forget owner".into());
    }
    let prior = prior_owner(cred_path);
    archive_audit(state_dir, &prior)?;
    scrub_owner_transients(state_dir);
    let token = cred_path.with_file_name(TOKEN_FILE);
    let _ = fs::remove_file(&token);
    fs::remove_file(cred_path).map_err(|e| format!("cannot remove credentials: {e}"))?;
    Ok(())
}

/// Fail-closed owner check: `false` on missing, unreadable, or re-paired
/// credentials (or mismatched owner).
pub fn pairing_is(cred_path: &Path, expected_owner: &str) -> bool {
    match read_credentials(cred_path) {
        Ok(Some(cred)) => pairing_owner(&cred) == expected_owner,
        _ => false,
    }
}
