// MUSE M1-B C2: owner_guard pairing_id epoch, crash-safe re-pairing, audit rotation.

use paperwork_bot_runtime::endpoint_pairing::DeviceCredential;
use paperwork_bot_runtime::owner_guard::{
    commit_new_pairing, forget_owner, is_owned_state_dir, pairing_is, pairing_owner,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

fn temp_dir(label: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "pw-owner-guard-{}-{}-{}",
        label,
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn cred(token_hash: &str, pairing_id: Option<&str>) -> DeviceCredential {
    DeviceCredential {
        device_id: "dev-001".into(),
        bot_name: "filing-bot".into(),
        server_url: "http://127.0.0.1:3100".into(),
        token_hash: token_hash.into(),
        pairing_id: pairing_id.map(str::to_string),
        issued_at_ms: 1_760_000_000_000,
        expires_at_ms: 1_760_086_400_000,
        allowed_folders: vec!["~/Documents/paperwork-inbox".into()],
    }
}

fn json_for(token_hash: &str) -> Vec<u8> {
    serde_json::to_vec(&cred(token_hash, None)).unwrap()
}

fn commit(dir: &Path, token_hash: &str) -> String {
    let cred_path = dir.join("credentials.json");
    let token_path = dir.join("device.token");
    commit_new_pairing(&cred_path, &token_path, &json_for(token_hash), b"raw-token-1").expect("commit pairing")
}

#[test]
fn pairing_owner_prefers_explicit_pairing_id() {
    let hash = "a".repeat(64);
    assert_eq!(pairing_owner(&cred(&hash, Some("deadbeef"))), "deadbeef");
}

#[test]
fn pairing_owner_legacy_hash_uses_first_32_chars() {
    let hash = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
    let owner = pairing_owner(&cred(hash, None));
    assert_eq!(owner, format!("legacy-hash-{}", &hash[..32]));
}

#[test]
fn pairing_owner_short_or_unicode_hash_never_panics() {
    let short = pairing_owner(&cred("abc", None));
    assert_eq!(short, "legacy-hash-abc");
    let unicode = pairing_owner(&cred("한글토", None));
    assert_eq!(unicode, "legacy-hash-한글토");
}

#[test]
fn commit_new_pairing_persists_epoch_and_pairing_is_fails_closed_on_mismatch() {
    let dir = temp_dir("epoch");
    let id = commit(&dir, &"b".repeat(64));
    assert_eq!(id.len(), 32);
    assert!(id.bytes().all(|b| b.is_ascii_hexdigit()));
    let cred_path = dir.join("credentials.json");
    assert!(pairing_is(&cred_path, &id));
    // Different expected owner (epoch mismatch) must fail closed.
    assert!(!pairing_is(&cred_path, "00000000000000000000000000000000"));
    // Re-pairing mints a new epoch and invalidates the old owner id.
    let id2 = commit(&dir, &"c".repeat(64));
    assert_ne!(id, id2);
    assert!(!pairing_is(&cred_path, &id));
    assert!(pairing_is(&cred_path, &id2));
    // Missing credentials fail closed.
    assert!(!pairing_is(&dir.join("nope.json"), &id2));
}

#[test]
fn re_pair_archives_prior_audit_chain_and_starts_fresh() {
    let dir = temp_dir("audit");
    let id = commit(&dir, &"d".repeat(64));
    let active = dir.join("audit.jsonl");
    let rotated = dir.join("audit.jsonl.1");
    fs::write(&active, format!("{{\"owner\":\"{id}\",\"n\":1}}\n")).unwrap();
    fs::write(&rotated, format!("{{\"owner\":\"{id}\",\"n\":0}}\n")).unwrap();
    let id2 = commit(&dir, &"e".repeat(64));
    let archive_dir = dir.join("audit-archive");
    let archived: Vec<_> = fs::read_dir(&archive_dir).unwrap().flatten().collect();
    assert_eq!(archived.len(), 2, "both active and rotated audit files must be archived");
    for entry in &archived {
        let name = entry.file_name().to_string_lossy().into_owned();
        let short: String = id.chars().take(12).collect();
        assert!(name.starts_with(&format!("{short}-")), "archived name {name} carries prior owner short id");
        assert!(name.ends_with(".jsonl"));
    }
    // A fresh (empty) chain exists for the new owner and the old files are gone.
    assert!(active.is_file() && fs::read_to_string(&active).unwrap().is_empty());
    assert!(!rotated.exists());
    let _ = id2;
}

#[test]
fn forget_owner_refuses_cas_mismatch_and_succeeds_on_match() {
    let dir = temp_dir("forget");
    let id = commit(&dir, &"f".repeat(64));
    let cred_path = dir.join("credentials.json");
    fs::write(dir.join("outbox"), b"pending").unwrap();
    // Wrong expected pairing id: refuse, keep all files.
    assert!(forget_owner(&cred_path, "wrong-epoch").is_err());
    assert!(cred_path.is_file());
    assert!(dir.join("device.token").is_file());
    assert!(dir.join("outbox").is_file());
    // Correct id: archives audit, scrubs transients, deletes token first.
    fs::write(dir.join("audit.jsonl"), b"{}\n").unwrap();
    assert!(forget_owner(&cred_path, &id).is_ok());
    assert!(!cred_path.exists(), "credentials must be deleted last");
    assert!(!dir.join("device.token").exists());
    assert!(!dir.join("outbox").exists());
    assert!(dir.join("audit-archive").is_dir());
}

#[test]
fn non_owned_state_dir_is_never_swept() {
    let dir = temp_dir("non-owned");
    // Pre-existing operator files in a directory owner_guard never initialized.
    fs::write(dir.join("outbox"), b"operator data").unwrap();
    fs::write(dir.join("error_report.json"), b"{}").unwrap();
    assert!(!is_owned_state_dir(&dir));
    let cred_path = dir.join("credentials.json");
    let token_path = dir.join("device.token");
    commit_new_pairing(&cred_path, &token_path, &json_for(&"g".repeat(64)), b"raw-token").unwrap();
    // owner_guard initialized the dir only now; pre-existing files survive.
    assert!(dir.join("outbox").is_file(), "non-owned pre-existing outbox must not be swept");
    assert!(dir.join("error_report.json").is_file(), "non-owned error_report must not be swept");
    assert!(is_owned_state_dir(&dir));
    // A later re-pair (now owned) scrubs the transients.
    commit_new_pairing(&cred_path, &token_path, &json_for(&"h".repeat(64)), b"raw-token-2").unwrap();
    assert!(!dir.join("outbox").exists(), "owned-dir re-pair scrubs transients");
    assert!(!dir.join("error_report.json").exists());
}
