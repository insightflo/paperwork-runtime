//! `run_endpoint_doctor_extended` audit-chain check and the `audit verify` / `endpoint-doctor` CLIs.
#![cfg(unix)]
#[allow(dead_code)]
mod common;

use common::{assert_failed_cleanly, assert_succeeded_cleanly, bot, stdout_json, TempDir};
use paperwork_bot_runtime::endpoint_audit::{AuditEntry, AuditLogger};
use paperwork_bot_runtime::endpoint_doctor::{run_endpoint_doctor, run_endpoint_doctor_extended, CheckStatus, DoctorExtendedOpts, DoctorInput, DoctorReport};
use paperwork_bot_runtime::service_install::write_endpoint_config;
use serde_json::Value;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

fn entry(task: &str) -> AuditEntry {
    AuditEntry {
        timestamp_ms: 1, task_id: task.into(), action: "read_file".into(), target_path: "/work".into(),
        allowed: true, exit_code: None, duration_ms: 1, summary: "ok".into(),
    }
}

fn fill(log: &Path, n: usize) {
    let logger = AuditLogger::new(log.to_path_buf(), u64::MAX);
    for i in 0..n {
        logger.append(&entry(&format!("t{i}"))).unwrap();
    }
}

fn tamper(log: &Path) {
    let raw = fs::read_to_string(log).unwrap();
    fs::write(log, raw.replacen("\"t1\"", "\"forged\"", 1)).unwrap();
}

fn input(dir: &TempDir) -> DoctorInput {
    fs::write(dir.join("config.json"), b"{}").unwrap();
    fs::set_permissions(dir.join("config.json"), fs::Permissions::from_mode(0o600)).unwrap();
    DoctorInput {
        server_url: "https://paperwork.example/api".into(), config_path: dir.join("config.json"),
        allowed_folders: vec![(dir.path().to_path_buf(), "rw".into())], outbox_dir: dir.join("outbox"), detected_clis: vec!["codex".into()],
    }
}

fn audit_check(report: &DoctorReport) -> CheckStatus {
    report.checks.iter().find(|c| c.id == "audit_chain").expect("audit_chain check present").status
}

#[test]
fn extended_doctor_passes_missing_and_intact_logs_and_fails_tampered_ones() {
    let dir = TempDir::new("doc-ext");
    let (input, log) = (input(&dir), dir.join("audit.jsonl"));
    let opts = DoctorExtendedOpts { audit_log: Some(log.clone()) };

    let missing = run_endpoint_doctor_extended(&input, &opts);
    assert_eq!(audit_check(&missing), CheckStatus::Pass);
    assert!(!log.exists(), "doctor must not create the log");

    fill(&log, 3);
    let intact = run_endpoint_doctor_extended(&input, &opts);
    assert_eq!(audit_check(&intact), CheckStatus::Pass);
    assert!(intact.ready);
    assert_eq!((intact.pass_count, intact.fail_count), (run_endpoint_doctor(&input).pass_count + 1, 0));

    tamper(&log);
    let broken = run_endpoint_doctor_extended(&input, &opts);
    assert_eq!(audit_check(&broken), CheckStatus::Fail);
    assert!(!broken.ready);
    assert_eq!(broken.fail_count, 1);
    let detail = &broken.checks.iter().find(|c| c.id == "audit_chain").unwrap().detail;
    assert!(detail.contains("hash mismatch"), "{detail}");
    assert!(broken.format_human().starts_with("Not ready:"));
}

#[test]
fn extended_doctor_without_an_audit_log_equals_the_base_report() {
    let dir = TempDir::new("doc-base");
    let input = input(&dir);
    let extended = run_endpoint_doctor_extended(&input, &DoctorExtendedOpts { audit_log: None });
    assert_eq!(extended, run_endpoint_doctor(&input));
    assert!(extended.checks.iter().all(|c| c.id != "audit_chain"));
}

#[test]
fn audit_verify_cli_exits_zero_when_intact_and_one_when_tampered() {
    let dir = TempDir::new("doc-cli");
    let log = dir.join("audit.jsonl");
    fill(&log, 3);
    let path = log.to_str().unwrap();
    let ok = bot(&dir, &["audit", "verify", path], None);
    assert_succeeded_cleanly(&ok);
    let report = stdout_json(&ok);
    assert_eq!((report["ok"].as_bool(), report["records"].as_u64()), (Some(true), Some(3)));
    assert_succeeded_cleanly(&bot(&dir, &["audit", "verify", path, "--with-rotated"], None));

    tamper(&log);
    let bad = bot(&dir, &["audit", "verify", path], None);
    assert_eq!(bad.status.code(), Some(1));
    assert!(assert_failed_cleanly(&bad).contains("line 2: hash mismatch"));
    assert_eq!(bot(&dir, &["audit", "verify", path, "--with-rotated"], None).status.code(), Some(1));
    assert_eq!(bot(&dir, &["audit", "verify"], None).status.code(), Some(1));
    assert_eq!(bot(&dir, &["audit", "verify", dir.join("none.jsonl").to_str().unwrap()], None).status.code(), Some(1));
}

#[test]
fn endpoint_doctor_cli_reports_the_audit_chain_next_to_the_config() {
    let dir = TempDir::new("doc-cli-run");
    let config = dir.join("endpoint.json");
    write_endpoint_config(&config, "http://localhost:3100", "test", &[dir.path().to_string_lossy().into_owned()]).unwrap();
    let run = || bot(&dir, &["endpoint-doctor", "--config", config.to_str().unwrap(), "--json"], None);
    let healthy: DoctorReport = serde_json::from_slice(&run().stdout).unwrap();
    assert!(healthy.ready && audit_check(&healthy) == CheckStatus::Pass);

    let log = dir.join("audit.jsonl");
    fill(&log, 3);
    tamper(&log);
    let out = run();
    assert_eq!(out.status.code(), Some(1));
    let report: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["ready"], false);
    assert!(report["checks"].as_array().unwrap().iter().any(|c| c["id"] == "audit_chain" && c["status"] == "Fail"));
}
