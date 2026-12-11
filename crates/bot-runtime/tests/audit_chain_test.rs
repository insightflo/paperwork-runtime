//! Hash-chained audit ledger: tamper evidence, rotation continuity, redaction and locking.
use paperwork_bot_runtime::audit_chain::*;
use paperwork_bot_runtime::endpoint_audit::{AuditEntry, AuditLogger};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);

struct Dir(PathBuf);
impl Dir {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("pwork-chain-{tag}-{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn log(&self) -> PathBuf {
        self.0.join("audit.jsonl")
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn entry(task: &str, summary: &str) -> AuditEntry {
    AuditEntry {
        timestamp_ms: 1, task_id: task.into(), action: "shell_exec".into(), target_path: "/work".into(),
        allowed: true, exit_code: Some(0), duration_ms: 3, summary: summary.into(),
    }
}

fn filled(tag: &str, n: usize, max_bytes: u64) -> (Dir, AuditLogger) {
    let dir = Dir::new(tag);
    let logger = AuditLogger::new(dir.log(), max_bytes);
    for i in 0..n {
        logger.append(&entry(&format!("t{i}"), &format!("record {i}"))).unwrap();
    }
    (dir, logger)
}

fn lines(path: &Path) -> Vec<String> {
    fs::read_to_string(path).unwrap().lines().map(String::from).collect()
}

fn write_lines(path: &Path, lines: &[String]) {
    fs::write(path, lines.join("\n") + "\n").unwrap();
}

#[test]
fn intact_chain_links_every_record_to_its_predecessor() {
    let (dir, _) = filled("intact", 3, u64::MAX);
    let report = verify_audit_file(&dir.log()).unwrap();
    assert_eq!((report.records, report.legacy_lines), (3, 0));
    let records: Vec<AuditChainRecord> = lines(&dir.log()).iter().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(records[0].prev_hash, GENESIS_HASH);
    assert_eq!(records[1].prev_hash, records[0].hash);
    assert_eq!(records[2].prev_hash, records[1].hash);
    assert_eq!(report.head_hash, records[2].hash);
    assert!(records.iter().all(|r| r.hash.len() == 64 && r.hash.bytes().all(|b| b.is_ascii_hexdigit())));
    assert_eq!(records[1].entry, entry("t1", "record 1"));
}

#[test]
fn modification_deletion_insertion_and_reordering_are_detected() {
    let (dir, _) = filled("tamper", 4, u64::MAX);
    let original = lines(&dir.log());
    let check = |mutated: Vec<String>, expect: &str| {
        write_lines(&dir.log(), &mutated);
        let err = verify_audit_file(&dir.log()).unwrap_err();
        assert!(err.contains(expect), "{expect}: {err}");
    };
    check(original.iter().enumerate().map(|(i, l)| if i == 1 { l.replace("record 1", "record X") } else { l.clone() }).collect(), "line 2: hash mismatch");
    check(vec![original[0].clone(), original[2].clone(), original[3].clone()], "line 2: prev_hash mismatch");
    check(vec![original[0].clone(), original[0].clone(), original[1].clone()], "line 2: prev_hash mismatch");
    check(vec![original[0].clone(), original[2].clone(), original[1].clone(), original[3].clone()], "line 2: prev_hash mismatch");
    let mut forged_hash = original.clone();
    forged_hash[3] = forged_hash[3].replace("\"hash\":\"", "\"hash\":\"0");
    check(forged_hash, "line 4");
    check(vec![original[0].clone(), "{not json".into()], "line 2: malformed record");
    write_lines(&dir.log(), &original);
    assert_eq!(verify_audit_file(&dir.log()).unwrap().records, 4);
}

#[test]
fn tail_truncation_is_the_documented_limit_of_an_unanchored_chain() {
    let (dir, _) = filled("truncate", 3, u64::MAX);
    let original = lines(&dir.log());
    write_lines(&dir.log(), &original[..2]);
    assert_eq!(verify_audit_file(&dir.log()).unwrap().records, 2, "needs an external head-hash anchor");
}

#[test]
fn rotation_keeps_one_continuous_chain_across_the_rotated_file() {
    let (dir, logger) = filled("rotate", 5, 300);
    let rotated = rotated_path(&dir.log());
    assert!(rotated.exists());
    let (old, active) = (lines(&rotated).len(), lines(&dir.log()).len());
    assert!(old > 0 && active > 0);
    assert_eq!(verify_with_rotated(&dir.log()).unwrap().records, old + active);
    assert_eq!(verify_audit_file(&dir.log()).unwrap().records, active, "active file alone verifies from its own anchor");
    let first_active: AuditChainRecord = serde_json::from_str(&lines(&dir.log())[0]).unwrap();
    let last_rotated: AuditChainRecord = serde_json::from_str(lines(&rotated).last().unwrap()).unwrap();
    assert_eq!(first_active.prev_hash, last_rotated.hash);
    logger.append(&entry("later", "after verify")).unwrap();
    assert!(verify_with_rotated(&dir.log()).is_ok());

    let backup = fs::read_to_string(&rotated).unwrap();
    fs::write(&rotated, backup.replacen("record", "forged", 1)).unwrap();
    assert!(verify_with_rotated(&dir.log()).unwrap_err().starts_with("rotated log line 1"));
    let (other, _) = filled("other-chain", 2, u64::MAX);
    fs::copy(other.log(), &rotated).unwrap();
    let err = verify_with_rotated(&dir.log()).unwrap_err();
    assert!(err.contains("prev_hash mismatch"), "{err}");
}

#[test]
fn metadata_and_free_text_are_redacted_before_hashing_and_writing() {
    let dir = Dir::new("redact");
    let meta = AuditPayloadMeta {
        params_sha256: Some("ab".repeat(32)), payload_bytes: Some(12), guard_layer1: Some("deny: token=layer1secret".into()),
        guard_layer2: Some("Bearer layer2secret".into()), guard_reason: Some("sensitive_path_access: sk-reasonsecret".into()),
    };
    let mut e = entry("t1", "ran with password=hunter2");
    e.target_path = "/work?token=pathsecret".into();
    append_chained(&dir.log(), u64::MAX, &e, Some(&meta)).unwrap();
    let raw = fs::read_to_string(dir.log()).unwrap();
    for secret in ["layer1secret", "layer2secret", "reasonsecret", "hunter2", "pathsecret"] {
        assert!(!raw.contains(secret), "{secret} reached disk: {raw}");
    }
    let record: AuditChainRecord = serde_json::from_str(raw.trim()).unwrap();
    assert_eq!(record.meta.guard_reason.as_deref(), Some("sensitive_path_access: sk-[REDACTED]"));
    assert_eq!(record.meta.guard_layer2.as_deref(), Some("Bearer [REDACTED]"));
    assert_eq!((record.meta.payload_bytes, record.meta.params_sha256), (Some(12), Some("ab".repeat(32))));
    assert!(verify_audit_file(&dir.log()).is_ok(), "hash covers the redacted bytes");
}

#[test]
fn concurrent_writers_and_shared_lock_readers_never_see_a_broken_chain() {
    let dir = Dir::new("concurrent");
    let log = dir.log();
    std::thread::scope(|scope| {
        for w in 0..4 {
            let log = log.clone();
            scope.spawn(move || {
                let logger = AuditLogger::new(log, u64::MAX);
                for i in 0..15 {
                    logger.append(&entry(&format!("w{w}-{i}"), "concurrent")).unwrap();
                }
            });
        }
        for _ in 0..2 {
            let log = log.clone();
            scope.spawn(move || {
                for _ in 0..40 {
                    verify_audit_file(&log).expect("reader saw a torn or broken chain");
                    AuditLogger::new(log.clone(), u64::MAX).read_recent(5).unwrap();
                }
            });
        }
    });
    assert_eq!(verify_audit_file(&log).unwrap().records, 60);
}

#[test]
fn torn_tail_is_never_glued_to_the_next_record_and_reads_stay_tolerant() {
    let (dir, logger) = filled("torn", 1, u64::MAX);
    fs::OpenOptions::new().append(true).open(dir.log()).and_then(|mut f| std::io::Write::write_all(&mut f, b"{\"task_id\":\"torn")).unwrap();
    logger.append(&entry("t2", "after crash")).unwrap();
    assert!(verify_audit_file(&dir.log()).unwrap_err().contains("line 2: malformed record"));
    let ids: Vec<String> = logger.read_recent(10).unwrap().into_iter().map(|e| e.task_id).collect();
    assert_eq!(ids, ["t0", "t2"]);
}

#[test]
fn legacy_unchained_prefix_is_tolerated_and_oversized_records_keep_the_chain() {
    let dir = Dir::new("legacy");
    fs::write(dir.log(), serde_json::to_string(&entry("old", "pre-chain")).unwrap() + "\n").unwrap();
    let logger = AuditLogger::new(dir.log(), u64::MAX);
    logger.append(&entry("big", &"x".repeat(300_000))).unwrap(); // larger than the tail window
    logger.append(&entry("next", "after the big record")).unwrap();
    let report = verify_audit_file(&dir.log()).unwrap();
    assert_eq!((report.records, report.legacy_lines), (2, 1));
    let mut mixed = lines(&dir.log());
    mixed.push(serde_json::to_string(&entry("late", "unchained")).unwrap());
    write_lines(&dir.log(), &mixed);
    assert!(verify_audit_file(&dir.log()).unwrap_err().contains("unchained record inside the chain"));
}

#[test]
fn reading_a_missing_log_creates_nothing_and_doctor_check_reports_state() {
    let dir = Dir::new("missing");
    assert_eq!(verify_audit_file(&dir.log()).unwrap().records, 0);
    assert!(read_lines(&dir.log()).unwrap().is_empty());
    assert!(audit_chain_doctor_check(&dir.log()).is_ok());
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0, "no log or lock file may appear");
    let logger = AuditLogger::new(dir.log(), u64::MAX);
    logger.append(&entry("t", "x")).unwrap();
    assert!(audit_chain_doctor_check(&dir.log()).unwrap().contains("1 records"));
    fs::write(dir.log(), lines(&dir.log())[0].replace("\"x\"", "\"y\"") + "\n").unwrap();
    assert!(audit_chain_doctor_check(&dir.log()).unwrap_err().contains("hash mismatch"));
}

#[test]
fn audit_cli_verifies_intact_and_rejects_tampered_or_malformed_requests() {
    let (dir, _) = filled("cli", 3, 250);
    let log = dir.log().to_string_lossy().into_owned();
    let run = |extra: &[&str]| {
        let mut args = vec!["verify".to_string(), log.clone()];
        args.extend(extra.iter().map(|s| s.to_string()));
        cmd_audit_cli(&args)
    };
    assert_eq!(run(&[]).unwrap()["ok"], true);
    assert!(run(&["--with-rotated"]).unwrap()["records"].as_u64() > run(&[]).unwrap()["records"].as_u64(), "rotated file is included");
    assert!(run(&["--bogus"]).unwrap_err().starts_with("usage:"));
    assert!(cmd_audit_cli(&["verify".into()]).unwrap_err().starts_with("usage:"));
    assert!(cmd_audit_cli(&["verify".into(), dir.0.join("none.jsonl").to_string_lossy().into_owned()]).is_err());
    let tampered = fs::read_to_string(dir.log()).unwrap().replacen("record", "RECORD", 1);
    fs::write(dir.log(), tampered).unwrap();
    assert!(run(&[]).unwrap_err().contains("hash mismatch"));
}

#[cfg(unix)]
#[test]
fn log_and_lock_files_are_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, _) = filled("perms", 1, u64::MAX);
    let lock = PathBuf::from(format!("{}.lock", dir.log().display()));
    for path in [dir.log(), lock] {
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600, "{path:?}");
    }
}
