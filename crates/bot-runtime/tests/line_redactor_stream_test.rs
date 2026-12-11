//! End-to-end streaming redaction: shell (`local_tools`) and drop-in command output never leak raw secrets,
//! including secrets in stderr, password collapses and single lines beyond the 64 KiB scan limit.
#![cfg(unix)]

#[allow(dead_code)]
mod common;

use common::TempDir;
use paperwork_bot_runtime::dropin_commands::DropinCatalog;
use paperwork_bot_runtime::line_redactor::{MAX_LINE_BYTES, OVERFLOW_MARKER};
use paperwork_bot_runtime::local_tools::{run_local_shell, FolderGrant, FolderMode};
use serde_json::{json, Value};

const TOKEN: &str = "pcp_term_TestSyntheticToken9876543210";
const TOKEN_FP: &str = "<redacted: 37 chars, sha256 b9d71c20>";
const ASSIGN_FP: &str = "api_token=<redacted: 20 chars, sha256 8a91722e>";

fn shell(tag: &str, command: &str) -> (String, String) {
    let tmp = TempDir::new(tag);
    let grants = [FolderGrant { path: tmp.path().to_path_buf(), mode: FolderMode::Rw }];
    let res = run_local_shell(&grants, tmp.path(), command, 20_000, 1 << 20).expect("shell runs");
    (res.stdout, res.stderr)
}

fn dropin(tag: &str, script: &str) -> Result<Value, String> {
    let tmp = TempDir::new(tag);
    let spec = json!({ "description": "Stream test", "exec": ["/bin/sh", "-c", script] });
    let catalog = DropinCatalog::from_files(vec![("stream.test.json".into(), spec.to_string().into_bytes())]);
    catalog.get("stream.test").expect("registered").run(&json!({}), tmp.path())
}

#[test]
fn shell_stdout_and_stderr_fingerprint_tokens_and_collapse_passwords() {
    let (out, err) = shell(
        "ls-basic",
        &format!("printf 'auth {TOKEN} end\\napi_token=Zx9Qm2Lp7Vt4Rk8Wn3Bc\\npassword=HighEntropyPassw0rd!ForTesting\\n'; printf 'warn {TOKEN}' >&2"),
    );
    assert_eq!(out, format!("auth {TOKEN_FP} end\n{ASSIGN_FP}\npassword=[REDACTED]\n"));
    assert_eq!(err, format!("warn {TOKEN_FP}"), "an unterminated final line is redacted by flush");
    assert!(![&out, &err].iter().any(|s| s.contains("TestSyntheticToken") || s.contains("HighEntropy") || s.contains("Zx9Qm2")));
}

#[test]
fn shell_secret_split_across_write_chunks_never_leaks() {
    let (out, _) = shell("ls-split", "printf 'api_token=Zx9Qm2'; sleep 0.2; printf 'Lp7Vt4Rk8Wn3Bc\\nnext line\\n'");
    assert_eq!(out, format!("{ASSIGN_FP}\nnext line\n"));
}

#[test]
fn shell_line_over_64_kib_fails_closed_without_leaking_the_tail() {
    let command = format!(
        "printf 'ok-before '; i=0; while [ $i -lt 14000 ]; do printf 'word '; i=$((i+1)); done; printf '{TOKEN} pwk_SyntheticTrailingKey0123456789abc tail\\napi_token=Zx9Qm2Lp7Vt4Rk8Wn3Bc\\n'"
    );
    let (out, _) = shell("ls-overflow", &command);
    assert!(out.contains(OVERFLOW_MARKER) && out.starts_with("ok-before word"));
    assert!(out.len() < MAX_LINE_BYTES, "the unscanned tail must be dropped, got {} bytes", out.len());
    assert!(!out.contains("TestSyntheticToken") && !out.contains("SyntheticTrailing"));
    assert!(out.ends_with(&format!("{OVERFLOW_MARKER}\n{ASSIGN_FP}\n")), "redaction resumes after the newline");
}

#[test]
fn dropin_plain_output_and_error_tail_are_redacted() {
    let ok = dropin("di-plain", &format!("printf 'ready {TOKEN}\\npassword=HighEntropyPassw0rd!ForTesting\\n'")).unwrap();
    assert_eq!(ok["output"], format!("ready {TOKEN_FP}\npassword=[REDACTED]\n"));
    let err = dropin("di-err", &format!("printf 'boom api_token=Zx9Qm2Lp7Vt4Rk8Wn3Bc {TOKEN}' >&2; exit 3")).unwrap_err();
    assert!(err.starts_with("dropin_exit_3: boom "), "{err}");
    assert!(!err.contains("Zx9Qm2") && !err.contains("TestSyntheticToken"), "{err}");
}

#[test]
fn dropin_json_object_output_keeps_its_shape_with_secrets_fingerprinted() {
    let ok = dropin("di-json", "printf '{\"status\": \"ok\", \"api_token\": \"Zx9Qm2Lp7Vt4Rk8Wn3Bc\", \"db_password\": \"HighEntropyPassw0rd!ForTesting\"}'").unwrap();
    assert_eq!(ok["status"], "ok");
    assert_eq!(ok["api_token"], "<redacted: 20 chars, sha256 8a91722e>");
    assert_eq!(ok["db_password"], "[REDACTED]");
}

#[test]
fn dropin_line_over_64_kib_never_leaks_the_unscanned_tail() {
    let script = format!("i=0; while [ $i -lt 14000 ]; do printf 'word '; i=$((i+1)); done; printf '{TOKEN} pwk_SyntheticTrailingKey0123456789abc'");
    let out = dropin("di-overflow", &script).unwrap();
    let text = out["output"].as_str().unwrap();
    assert!(text.ends_with(OVERFLOW_MARKER) && text.len() < MAX_LINE_BYTES);
    assert!(!text.contains("TestSyntheticToken") && !text.contains("SyntheticTrailing"));
}
