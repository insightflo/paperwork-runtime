//! Panic-safe crash / SIGKILL reporting: record lifecycle, boot-id and PID liveness, report budget.
#[allow(dead_code)]
mod common;

use common::TempDir;
use paperwork_bot_runtime::crash_report::{
    boot_id, enforce_report_budget, mark_sent, pending_report, pid_is_alive, sanitize_link_tag, RunGuard,
    ENV_ERROR_REPORT, RECORD_FILE,
};
use paperwork_bot_runtime::wss_protocol::{EndpointLinkErrorReportFrame, MAX_LINK_ERROR_REPORT_BYTES};
use serde_json::{json, Value};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard};

/// The env switch and the process-wide panic hook are global: run the tests one at a time.
static SERIAL: Mutex<()> = Mutex::new(());
fn serial() -> MutexGuard<'static, ()> {
    let guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    std::env::remove_var(ENV_ERROR_REPORT);
    guard
}

fn record(dir: &TempDir) -> Value {
    serde_json::from_slice(&std::fs::read(dir.join(RECORD_FILE)).expect("record file")).expect("record json")
}

fn write_run(dir: &TempDir, boot: &str, pid: u32) {
    let run = json!({ "boot_id": boot, "pid": pid, "version": "0.1.0", "count": 0 });
    std::fs::write(dir.join(RECORD_FILE), json!({ "run": run }).to_string()).unwrap();
}

fn dead_pid() -> u32 {
    let mut child = Command::new(std::env::current_exe().unwrap()).arg("--list").stdout(Stdio::null()).spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
}

fn live_child() -> Child {
    #[cfg(unix)]
    return Command::new("sleep").arg("30").spawn().unwrap();
    #[cfg(windows)]
    return Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
}

fn simulate_kill(guard: RunGuard) { std::mem::forget(guard); }

#[test]
fn boot_id_is_stable_and_pid_probe_tells_live_from_dead() {
    let _s = serial();
    assert!(!boot_id().is_empty(), "this platform must expose a boot id");
    assert_eq!(boot_id(), boot_id());
    assert!(pid_is_alive(std::process::id()));
    assert!(!pid_is_alive(0) && !pid_is_alive(dead_pid()));
}

#[test]
fn clean_run_leaves_no_record_and_no_report() {
    let _s = serial();
    let dir = TempDir::new("crash-clean");
    drop(RunGuard::begin(dir.path(), "1.0.0"));
    assert!(!dir.join(RECORD_FILE).exists(), "a clean end removes the record");
    assert!(pending_report(dir.path()).is_none());
    let _running = RunGuard::begin(dir.path(), "1.0.0");
    assert_eq!(record(&dir)["run"]["pid"], std::process::id());
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(dir.join(RECORD_FILE)).unwrap().permissions()) & 0o777, 0o600);
}

#[test]
fn killed_run_with_dead_pid_on_same_boot_is_reported_and_counted() {
    let _s = serial();
    let dir = TempDir::new("crash-kill");
    write_run(&dir, &boot_id(), dead_pid());
    simulate_kill(RunGuard::begin(dir.path(), "1.0.0"));
    let frame = pending_report(dir.path()).expect("unclean exit is pending");
    assert_eq!((frame.kind.as_str(), frame.code.as_str(), frame.category.as_str()), ("link.error_report", "crash", "unclean_exit"));
    assert_eq!((frame.consecutive_count, frame.uptime_seconds), (Some(1), None));
    simulate_kill(RunGuard::begin(dir.path(), "1.0.0")); // killed again before the report went out
    assert_eq!(pending_report(dir.path()).unwrap().consecutive_count, Some(2));
    let wire = serde_json::to_value(pending_report(dir.path()).unwrap()).unwrap();
    assert_eq!(wire["consecutiveCount"], 2);
    assert!(wire.get("uptimeSeconds").is_none() && wire.get("consecutive_count").is_none());
}

#[test]
fn other_boot_or_live_pid_is_not_a_crash() {
    let _s = serial();
    let (other_boot, live) = (TempDir::new("crash-boot"), TempDir::new("crash-live"));
    write_run(&other_boot, "boot-from-yesterday", dead_pid());
    drop(RunGuard::begin(other_boot.path(), "1.0.0"));
    assert!(pending_report(other_boot.path()).is_none(), "a reboot is not a crash");
    let mut child = live_child();
    write_run(&live, &boot_id(), child.id());
    drop(RunGuard::begin(live.path(), "1.0.0"));
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(pending_report(live.path()).is_none(), "another live service owns that run");
}

#[test]
fn panic_keeps_its_record_and_never_leaks_message_or_path() {
    let _s = serial();
    let dir = TempDir::new("crash-panic");
    let path = dir.path().to_path_buf();
    let crashed = std::thread::spawn(move || {
        let _guard = RunGuard::begin(&path, "1.0.0");
        std::thread::sleep(std::time::Duration::from_millis(20));
        panic!("secret-message /Users/alice/private token=abc123");
    }).join();
    assert!(crashed.is_err());
    let saved = record(&dir);
    assert_eq!(saved["run"]["fault"]["cause"], "panic", "drop during unwinding must not clear the record");
    let location = saved["run"]["fault"]["location"].as_str().unwrap();
    assert!(location.starts_with("crash_report_test.rs:"), "{location}");
    assert!(saved["run"]["uptime_seconds"].as_u64().is_some());
    let leaked = |text: &str| text.contains("secret-message") || text.contains("alice") || text.contains("abc123") || text.contains("/Users");
    assert!(!leaked(&saved.to_string()));

    drop(RunGuard::begin(dir.path(), "1.0.0")); // next start
    let frame = pending_report(dir.path()).expect("panic report");
    assert_eq!((frame.code.as_str(), frame.category.as_str()), ("crash", "unhandled_panic"));
    assert_eq!(frame.consecutive_count, Some(1));
    assert!(frame.uptime_seconds.is_some());
    assert!(frame.summary.contains("after panic at crash_report_test.rs:"), "{}", frame.summary);
    assert!(!leaked(&serde_json::to_string(&frame).unwrap()));
}

#[test]
fn clean_drop_after_the_hook_flagged_a_panic_on_the_same_thread_keeps_the_record() {
    let _s = serial();
    let dir = TempDir::new("crash-caught");
    let guard = RunGuard::begin(dir.path(), "1.0.0");
    let caught = std::panic::catch_unwind(|| panic!("handled elsewhere"));
    assert!(caught.is_err());
    drop(guard); // not unwinding any more, but the hook already recorded a panic for this run
    assert_eq!(record(&dir)["run"]["fault"]["cause"], "panic");
    drop(RunGuard::begin(dir.path(), "1.0.0"));
    assert_eq!(pending_report(dir.path()).unwrap().category, "unhandled_panic");
}

#[test]
fn disabled_by_env_records_and_reports_nothing() {
    let _s = serial();
    let dir = TempDir::new("crash-off");
    write_run(&dir, &boot_id(), dead_pid());
    std::env::set_var(ENV_ERROR_REPORT, "0");
    let guard = RunGuard::begin(dir.path(), "1.0.0");
    assert!(pending_report(dir.path()).is_none());
    assert_eq!(record(&dir)["run"]["version"], "0.1.0", "the disabled guard leaves the record untouched");
    drop(guard);
    std::env::set_var(ENV_ERROR_REPORT, "1");
    drop(RunGuard::begin(dir.path(), "1.0.0"));
    assert!(pending_report(dir.path()).is_some(), "any value but 0 keeps reporting on");
    std::env::remove_var(ENV_ERROR_REPORT);
}

#[test]
fn mark_sent_clears_only_the_pending_report() {
    let _s = serial();
    let dir = TempDir::new("crash-sent");
    write_run(&dir, &boot_id(), dead_pid());
    let running = RunGuard::begin(dir.path(), "1.0.0");
    assert!(pending_report(dir.path()).is_some());
    mark_sent(dir.path());
    assert!(pending_report(dir.path()).is_none());
    assert_eq!(record(&dir)["run"]["pid"], std::process::id(), "the live run record survives");
    drop(running);
    assert!(!dir.join(RECORD_FILE).exists());
}

#[test]
fn tampered_or_unknown_pending_records_are_ignored_or_sanitized() {
    let _s = serial();
    let dir = TempDir::new("crash-tamper");
    let write = |pending: Value| std::fs::write(dir.join(RECORD_FILE), json!({ "pending": pending }).to_string()).unwrap();
    write(json!({ "reason": "rm -rf /", "consecutive_count": 1 }));
    assert!(pending_report(dir.path()).is_none());
    write(json!({ "reason": "unhandled_panic", "location": "/etc/passwd:1", "consecutive_count": 99999, "uptime_seconds": 1u64 << 40 }));
    let frame = pending_report(dir.path()).unwrap();
    assert_eq!((frame.summary.as_str(), frame.consecutive_count, frame.uptime_seconds), ("service ended after panic", Some(10_000), Some(1_000_000_000)));
    std::fs::write(dir.join(RECORD_FILE), "not json").unwrap();
    assert!(pending_report(dir.path()).is_none());
}

#[test]
fn report_budget_and_tag_sanitizing_hold() {
    let long = format!("{}\"\\{}", "한국어".repeat(200), "x".repeat(300));
    let mut frame = EndpointLinkErrorReportFrame::new_sanitized("crash", "unclean_exit", &long);
    frame.consecutive_count = Some(10_000);
    frame.uptime_seconds = Some(1_000_000_000);
    enforce_report_budget(&mut frame);
    let json = serde_json::to_string(&frame).unwrap();
    assert!(json.len() <= MAX_LINK_ERROR_REPORT_BYTES, "len {}", json.len());
    assert_eq!(serde_json::from_str::<EndpointLinkErrorReportFrame>(&json).unwrap(), frame);
    assert_eq!(sanitize_link_tag("bad code!", "fb", 48), "badcode");
    assert_eq!(sanitize_link_tag("!!!", "fb", 48), "fb");
    assert_eq!(sanitize_link_tag(&"a".repeat(100), "fb", 32).len(), 32);
}
