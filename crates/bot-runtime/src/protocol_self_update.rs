// Portions adapted from get-bb/bb (apps/host-daemon/src/protocol-self-update.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! Signed self-update primitives: SHA-256 artifact verification (fail closed),
//! staged `0755` install with atomic rename and rollback, and a persisted
//! exponential-backoff attempt ledger.

use crate::token::constant_time_eq;
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

pub const SELF_UPDATE_INITIAL_RETRY_DELAY_MS: u64 = 5_000;
pub const SELF_UPDATE_MAX_RETRY_DELAY_MS: u64 = 300_000;
/// Response header carrying the expected lowercase-hex SHA-256 of the artifact.
pub const ARTIFACT_DIGEST_HEADER: &str = "x-paperwork-artifact-sha256";
pub const ARTIFACT_MAX_BYTES: usize = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelfUpdateResult {
    Failed,
    Skipped,
    Updated,
}

/// Persisted attempt record (`protocol_version` scopes the backoff).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAttempt {
    pub attempted_at_ms: u64,
    pub attempt_count: u32,
    pub protocol_version: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptPlan {
    /// Proceed and record this attempt before downloading.
    Proceed(UpdateAttempt),
    /// Still inside the backoff window.
    BackingOff { retry_at_ms: u64 },
}

/// Only a strictly newer server protocol triggers an update (no downgrades).
pub fn should_update(local_protocol: u32, server_protocol: u32) -> bool {
    server_protocol > local_protocol
}

/// `5s * 2^(attempt-1)` capped at 300s; `attempt_count` is the previous attempt count.
pub fn backoff_delay_ms(attempt_count: u32) -> u64 {
    let shift = attempt_count.saturating_sub(1).min(32);
    SELF_UPDATE_INITIAL_RETRY_DELAY_MS.saturating_mul(1u64 << shift).min(SELF_UPDATE_MAX_RETRY_DELAY_MS)
}

/// Decides whether an attempt may start now (`force` bypasses backoff and resets the count).
pub fn plan_attempt(previous: Option<UpdateAttempt>, server_protocol: u32, now_ms: u64, force: bool) -> AttemptPlan {
    let previous = previous.filter(|p| p.protocol_version == server_protocol);
    if let Some(prev) = previous {
        let retry_at_ms = prev.attempted_at_ms.saturating_add(backoff_delay_ms(prev.attempt_count));
        if !force && now_ms < retry_at_ms {
            return AttemptPlan::BackingOff { retry_at_ms };
        }
    }
    let attempt_count = match previous {
        Some(prev) if !force => prev.attempt_count.saturating_add(1),
        _ => 1,
    };
    AttemptPlan::Proceed(UpdateAttempt { attempted_at_ms: now_ms, attempt_count, protocol_version: server_protocol })
}

/// Atomically writes `bytes` (`tmp` + `sync` + `rename`) with Unix `mode`.
pub fn write_file_atomic(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let tmp = staged_path(path, &unique_tmp_suffix())?;
    let result = (|| -> std::io::Result<()> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(mode);
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?;
        #[cfg(not(unix))]
        let _ = mode;
        fs::rename(&tmp, path)?;
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            if let Ok(dir) = fs::File::open(parent) {
                let _ = dir.sync_all();
            }
        }
        Ok(())
    })();
    result.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("atomic write failed: {e}")
    })
}

/// `<nanos>-<counter>.tmp`: unique per call so `create_new` never reuses a
/// pre-planted file or symlink at the staging path.
fn unique_tmp_suffix() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{nanos}-{}.tmp", SEQ.fetch_add(1, Ordering::Relaxed))
}

fn staged_path(path: &Path, suffix: &str) -> Result<PathBuf, String> {
    let name = path.file_name().and_then(|n| n.to_str()).ok_or("path needs a UTF-8 file name")?;
    Ok(path.with_file_name(format!(".{name}.{}.{suffix}", std::process::id())))
}

pub fn read_attempt(path: &Path) -> Option<UpdateAttempt> {
    let attempt: UpdateAttempt = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (attempt.attempt_count > 0 && attempt.protocol_version > 0).then_some(attempt)
}

pub fn write_attempt(path: &Path, attempt: &UpdateAttempt) -> Result<(), String> {
    let mut body = serde_json::to_vec(attempt).map_err(|e| e.to_string())?;
    body.push(b'\n');
    write_file_atomic(path, &body, 0o600)
}

/// Lowercase-hex SHA-256 of `bytes`.
pub fn sha256_hex_bytes(bytes: &[u8]) -> String {
    digest(&SHA256, bytes).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// Validates the digest header value: exactly 64 lowercase hex characters.
pub fn parse_digest_header(value: Option<&str>) -> Result<String, String> {
    let value = value.map(str::trim).ok_or("artifact digest header is missing")?;
    if value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(value.to_string())
    } else {
        Err("artifact digest header is not a 64-character lowercase hex SHA-256".into())
    }
}

/// Constant-time digest check; fails closed on malformed or mismatching digests.
pub fn verify_artifact_digest(bytes: &[u8], expected_hex: &str) -> Result<(), String> {
    let expected = parse_digest_header(Some(expected_hex))?;
    if bytes.len() > ARTIFACT_MAX_BYTES {
        return Err("artifact exceeds the maximum allowed size".into());
    }
    let actual = sha256_hex_bytes(bytes);
    if constant_time_eq(actual.as_bytes(), expected.as_bytes()) {
        Ok(())
    } else {
        Err("artifact SHA-256 digest mismatch; refusing to install".to_string())
    }
}

/// Verifies `bytes` against `expected_hex`, then swaps them into `target`
/// (`0755`) via a staged `.tmp` file, keeping a `.bak` for rollback. A bad
/// digest returns before anything is written; `target` is never touched.
pub fn install_verified_binary(bytes: &[u8], expected_hex: &str, target: &Path) -> Result<(), String> {
    verify_artifact_digest(bytes, expected_hex)?;
    let staged = staged_path(target, "update.tmp")?;
    let backup = staged_path(target, "update.bak")?;
    write_file_atomic(&staged, bytes, 0o755)?;
    let had_target = target.exists();
    if had_target {
        if let Err(e) = fs::rename(target, &backup) {
            let _ = fs::remove_file(&staged);
            return Err(format!("backup of current binary failed: {e}"));
        }
    }
    if let Err(e) = fs::rename(&staged, target) {
        if had_target {
            let _ = fs::rename(&backup, target);
        }
        let _ = fs::remove_file(&staged);
        return Err(format!("swap failed, rolled back: {e}"));
    }
    let _ = fs::remove_file(&backup);
    Ok(())
}
