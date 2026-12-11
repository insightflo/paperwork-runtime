// Portions adapted from facebookincubator/muse-gadget-sdk (linux/examples/command_guard/ledger.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Tamper-evident SHA-256 hash-chained audit ledger (JSONL, owner-only).
//!
//! Every record carries `prev_hash` and `hash = SHA-256(prev_hash || canonical_json(record))`
//! where the canonical JSON has sorted keys and excludes `hash`/`prev_hash`.
//!
//! **Threat-model limit:** the chain detects in-place modification, insertion, mid-chain
//! deletion and reordering. It cannot by itself detect tail truncation (or a full rewrite by
//! a writer that recomputes every hash) without an external head-hash anchor.
//!
//! Writers hold a process mutex plus an exclusive lock on `<log>.lock` across
//! `read-tail-hash -> rotate-if-over-limit -> append -> flush -> sync_all`; readers hold the
//! shared lock so they never observe a half-written record.

use crate::endpoint_audit::{redact_sensitive, AuditEntry, AuditLogger};
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
static WRITER: Mutex<()> = Mutex::new(());

/// Guard/payload metadata recorded next to an audited action (strings are redacted first).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditPayloadMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")] pub params_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub payload_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub guard_layer1: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub guard_layer2: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub guard_reason: Option<String>,
}

/// One persisted ledger line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditChainRecord {
    #[serde(flatten)]
    pub entry: AuditEntry,
    #[serde(flatten)]
    pub meta: AuditPayloadMeta,
    pub prev_hash: String,
    pub hash: String,
}

/// Result of a successful chain verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainReport {
    pub records: usize,
    /// Unchained lines written before the chain was introduced (tolerated as a prefix only).
    pub legacy_lines: usize,
    pub head_hash: String,
}

pub fn rotated_path(path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.1", path.to_string_lossy()))
}

fn canonical(v: &Value) -> String {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            format!("{{{}}}", keys.iter().map(|k| format!("{}:{}", Value::String((*k).clone()), canonical(&m[*k]))).collect::<Vec<_>>().join(","))
        }
        Value::Array(a) => format!("[{}]", a.iter().map(canonical).collect::<Vec<_>>().join(",")),
        other => other.to_string(),
    }
}

fn chain_hash(prev_hash: &str, body: &Value) -> String {
    let sum = digest(&SHA256, format!("{prev_hash}{}", canonical(body)).as_bytes());
    sum.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// Opens (creating, `0600` on Unix) the sibling `<log>.lock` and locks it.
fn lock(log: &Path, exclusive: bool) -> Result<File, String> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let file = opts.open(format!("{}.lock", log.to_string_lossy())).map_err(|e| format!("audit_lock_open_failed: {e}"))?;
    let locked = if exclusive { file.lock() } else { file.lock_shared() };
    locked.map_err(|e| format!("audit_lock_failed: {e}"))?;
    Ok(file)
}

/// Hash of the newest chained record and whether the file ends on a line boundary.
fn tail_state(path: &Path) -> Result<(String, bool), String> {
    let Ok(mut file) = File::open(path) else { return Ok((GENESIS_HASH.into(), true)) };
    let len = file.metadata().map_err(|e| format!("audit_read_failed: {e}"))?.len();
    let mut window: u64 = 64 * 1024; // grows when a single record is larger than the window
    loop {
        let mut buf = Vec::new();
        file.seek(SeekFrom::Start(len.saturating_sub(window))).and_then(|_| file.read_to_end(&mut buf)).map_err(|e| format!("audit_read_failed: {e}"))?;
        let text = String::from_utf8_lossy(&buf);
        let hash = text.lines().rev().find_map(|l| serde_json::from_str::<Value>(l).ok()?.get("hash")?.as_str().map(String::from));
        if hash.is_some() || window >= len {
            return Ok((hash.unwrap_or_else(|| GENESIS_HASH.into()), buf.is_empty() || buf.ends_with(b"\n")));
        }
        window *= 4;
    }
}

/// Appends one chained record for `entry` (any JSON object; `summary`/`target_path` and every
/// `meta` string are redacted before serialization and hashing).
pub fn append_chained<T: Serialize>(path: &Path, max_bytes: u64, entry: &T, meta: Option<&AuditPayloadMeta>) -> Result<(), String> {
    let mut body = serde_json::to_value(entry).map_err(|e| format!("audit_serialize_failed: {e}"))?;
    let fields = body.as_object_mut().ok_or("audit_serialize_failed: entry must be an object")?;
    for key in ["summary", "target_path"] {
        if let Some(Value::String(s)) = fields.get_mut(key) {
            *s = redact_sensitive(s);
        }
    }
    if let Some(meta) = meta {
        let mut safe = meta.clone();
        for s in [&mut safe.guard_layer1, &mut safe.guard_layer2, &mut safe.guard_reason].into_iter().flatten() {
            *s = redact_sensitive(s);
        }
        if let Ok(Value::Object(extra)) = serde_json::to_value(&safe) {
            fields.extend(extra);
        }
    }
    let _process = WRITER.lock().map_err(|_| "audit_lock_poisoned".to_string())?;
    let _file_lock = lock(path, true)?;
    let (prev, mut at_line_start) = tail_state(path)?;
    if fs::metadata(path).map(|m| m.len()).unwrap_or(0) > max_bytes {
        let rotated = rotated_path(path);
        let _ = fs::remove_file(&rotated);
        fs::rename(path, &rotated).map_err(|e| format!("audit_rotate_failed: {e}"))?;
        at_line_start = true;
    }
    let hash = chain_hash(&prev, &body);
    body["prev_hash"] = json!(prev);
    body["hash"] = json!(hash);
    let mut line = serde_json::to_string(&body).map_err(|e| format!("audit_serialize_failed: {e}"))?;
    line.push('\n');
    if !at_line_start {
        line.insert(0, '\n'); // never glue a record onto a torn previous line
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut file = opts.open(path).map_err(|e| format!("audit_open_failed: {e}"))?;
    #[cfg(unix)]
    file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(|e| format!("audit_perms_failed: {e}"))?;
    file.write_all(line.as_bytes()).and_then(|_| file.flush()).and_then(|_| file.sync_all()).map_err(|e| format!("audit_append_failed: {e}"))
}

/// Reads each of `paths` under the shared lock of the last one; `None` for missing files
/// (nothing is created when none exists).
fn read_shared(paths: &[&Path]) -> Result<Vec<Option<String>>, String> {
    if !paths.iter().any(|p| p.exists()) {
        return Ok(vec![None; paths.len()]);
    }
    let _lock = lock(paths[paths.len() - 1], false).ok(); // best effort: read-only dirs cannot hold a lock file
    paths.iter().map(|p| match fs::read(p) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("audit_read_failed: {e}")),
    }).collect()
}

/// Non-empty lines of the active log (shared lock); missing log reads as empty.
pub fn read_lines(path: &Path) -> Result<Vec<String>, String> {
    let text = read_shared(&[path])?.remove(0).unwrap_or_default();
    Ok(text.lines().filter(|l| !l.trim().is_empty()).map(String::from).collect())
}

fn verify_text(text: &str, first_prev: Option<&str>) -> Result<ChainReport, String> {
    let (mut expected, mut records, mut legacy_lines) = (first_prev.map(String::from), 0, 0);
    for (i, line) in text.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let n = i + 1;
        let mut value: Value = serde_json::from_str(line).map_err(|_| format!("line {n}: malformed record"))?;
        let fields = value.as_object_mut().ok_or(format!("line {n}: record is not an object"))?;
        let (Some(Value::String(prev)), Some(Value::String(hash))) = (fields.remove("prev_hash"), fields.remove("hash")) else {
            if records > 0 {
                return Err(format!("line {n}: unchained record inside the chain"));
            }
            legacy_lines += 1;
            continue;
        };
        if expected.as_deref().is_some_and(|e| e != prev) {
            return Err(format!("line {n}: prev_hash mismatch (record removed, inserted or reordered)"));
        }
        if chain_hash(&prev, &value) != hash {
            return Err(format!("line {n}: hash mismatch (record modified)"));
        }
        (expected, records) = (Some(hash), records + 1);
    }
    Ok(ChainReport { records, legacy_lines, head_hash: expected.unwrap_or_else(|| GENESIS_HASH.into()) })
}

/// Verifies the active log alone (its first `prev_hash` is accepted as the anchor).
pub fn verify_audit_file(path: &Path) -> Result<ChainReport, String> {
    let text = read_shared(&[path])?.remove(0).unwrap_or_default();
    verify_text(&text, None)
}

/// Verifies `<log>.1` and the active log as one continuous chain (single shared lock).
pub fn verify_with_rotated(path: &Path) -> Result<ChainReport, String> {
    let rotated = rotated_path(path);
    let mut texts = read_shared(&[&rotated, path])?;
    let (active, old) = (texts.remove(1), texts.remove(0));
    let old = old.map(|t| verify_text(&t, None).map_err(|e| format!("rotated log {e}"))).transpose()?;
    let mut report = verify_text(&active.unwrap_or_default(), old.as_ref().map(|r| r.head_hash.as_str()))?;
    if let Some(old) = old {
        if report.records == 0 {
            report.head_hash = old.head_hash;
        }
        report.records += old.records;
    }
    Ok(report)
}

/// Doctor check detail: `Ok` = pass, `Err` = fail. A missing log is a pass (nothing to verify).
pub fn audit_chain_doctor_check(path: &Path) -> Result<String, String> {
    if !path.exists() && !rotated_path(path).exists() {
        return Ok("No audit log yet; nothing to verify".into());
    }
    match verify_with_rotated(path) {
        Ok(r) => Ok(format!("Hash chain intact ({} records, {} legacy lines)", r.records, r.legacy_lines)),
        Err(e) => Err(format!("Audit chain verification failed: {e}")),
    }
}

/// `paperwork-bot audit verify <path> [--with-rotated]`.
pub fn cmd_audit_cli(args: &[String]) -> Result<Value, String> {
    let usage = "usage: paperwork-bot audit verify <path> [--with-rotated]";
    let (Some("verify"), Some(path)) = (args.first().map(String::as_str), args.get(1).filter(|p| !p.is_empty() && !p.starts_with("--"))) else { return Err(usage.into()) };
    let with_rotated = match args.get(2..).unwrap_or_default() {
        [] => false,
        [flag] if flag == "--with-rotated" => true,
        _ => return Err(usage.into()),
    };
    let path = Path::new(path);
    if !(path.exists() || with_rotated && rotated_path(path).exists()) {
        return Err("audit log not found".into());
    }
    let report = if with_rotated { verify_with_rotated(path) } else { verify_audit_file(path) }?;
    Ok(json!({ "ok": true, "records": report.records, "legacyLines": report.legacy_lines, "headHash": report.head_hash }))
}

/// `endpoint-audit` body: newest entries, re-redacted (the log may be written outside `append`).
pub fn cmd_endpoint_audit_read(log: &Path, limit: usize) -> Result<Value, String> {
    let mut entries = AuditLogger::new(log.to_path_buf(), u64::MAX).read_recent(limit)?;
    for entry in &mut entries {
        entry.summary = redact_sensitive(&entry.summary);
    }
    serde_json::to_value(entries).map_err(|e| format!("failed to serialize audit entries: {e}"))
}
