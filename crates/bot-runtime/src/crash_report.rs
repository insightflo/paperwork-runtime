// Portions adapted from facebookincubator/muse-gadget-sdk (linux/src/musegadget/error_report.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Tells the server, once, that the previous run crashed.
//!
//! [`RunGuard`] keeps a small `error_report.json` in the state directory. A run that panics, or that
//! vanishes while the machine stays up (SIGKILL, OOM), leaves its record behind; the next run turns it
//! into one `link.error_report`. The report carries the cause, the `<file>:<line>` of a panic, an uptime
//! and a consecutive count — never a panic message, an absolute path or anything naming the device or owner.
//! Disabled by `PAPERWORK_ERROR_REPORT=0`. Also hosts the shared report sanitizing and size budget.
use crate::owner_guard::OwnerLock;
use crate::wss_protocol::{EndpointLinkErrorReportFrame, MAX_LINK_ERROR_REPORT_BYTES};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock};
use std::{fs, thread, time::Instant};

pub const ENV_ERROR_REPORT: &str = "PAPERWORK_ERROR_REPORT";
pub const RECORD_FILE: &str = "error_report.json";
const MAX_CONSECUTIVE: u64 = 10_000;

pub fn enabled() -> bool {
    std::env::var(ENV_ERROR_REPORT).map_or(true, |v| v != "0")
}

/// Keeps `[A-Za-z0-9_.-]` only, at most `max_chars`; `fallback` when nothing is left.
pub fn sanitize_link_tag(input: &str, fallback: &str, max_chars: usize) -> String {
    let out: String = input.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')).take(max_chars).collect();
    if out.is_empty() { fallback.into() } else { out }
}

fn scrubbed_token(token: &str) -> bool {
    if token.starts_with('/') && token.len() > 1 { return true; }
    let bytes = token.as_bytes();
    if bytes.len() >= 4 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/') { return true; }
    token.find('@').is_some_and(|at| token.get(at + 1..).is_some_and(|after| after.contains('.')))
}

/// Redacts secrets, flattens control characters and replaces path/email-shaped tokens.
pub fn sanitize_error_summary(summary: &str) -> String {
    let redacted = crate::token::redact_secrets(summary);
    let flattened: String = redacted.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let out = flattened.split_whitespace().map(|t| if scrubbed_token(t) { "[redacted]" } else { t }).collect::<Vec<_>>().join(" ");
    if out.is_empty() { "redacted".into() } else { out.chars().take(1024).collect() }
}

/// Truncates the summary until the serialized frame fits `MAX_LINK_ERROR_REPORT_BYTES` (UTF-8 safe).
pub fn enforce_report_budget(frame: &mut EndpointLinkErrorReportFrame) {
    let json_len = |f: &EndpointLinkErrorReportFrame| serde_json::to_string(f).map_or(usize::MAX, |s| s.len());
    while json_len(frame) > MAX_LINK_ERROR_REPORT_BYTES && !frame.summary.is_empty() {
        let cut = frame.summary.char_indices().next_back().map_or(0, |(i, _)| i);
        frame.summary.truncate(cut);
    }
}

/// Identifier of the current boot (empty when unknown, which disables unclean-exit detection).
pub fn boot_id() -> String {
    static CACHE: OnceLock<String> = OnceLock::new();
    CACHE.get_or_init(read_boot_id).clone()
}
#[cfg(target_os = "linux")]
fn read_boot_id() -> String {
    fs::read_to_string("/proc/sys/kernel/random/boot_id").map(|s| s.trim().to_owned()).unwrap_or_default()
}
#[cfg(target_os = "macos")]
fn read_boot_id() -> String {
    let out = std::process::Command::new("/usr/sbin/sysctl").args(["-n", "kern.bootsessionuuid"]).output();
    out.ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned()).unwrap_or_default()
}
#[cfg(windows)]
fn read_boot_id() -> String {
    let key = r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters";
    let out = std::process::Command::new("reg.exe").args(["query", key, "/v", "BootId"]).output();
    let text = out.ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    text.lines().find(|l| l.contains("BootId")).and_then(|l| l.split_whitespace().last()).unwrap_or_default().to_owned()
}
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn read_boot_id() -> String { String::new() }

/// Whether `pid` is a live process (a process we may not signal still counts as alive).
#[cfg(unix)]
pub fn pid_is_alive(pid: u32) -> bool { paperwork_ops_control::nofollow_dir::pid_is_alive(pid) }
#[cfg(windows)]
pub fn pid_is_alive(pid: u32) -> bool {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn GetExitCodeProcess(handle: *mut c_void, code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_ACCESS_DENIED: i32 = 5;
    if pid == 0 { return false; }
    // SAFETY: plain Win32 calls; the handle is closed on every path that opened it.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() { return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED); }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        ok && code == STILL_ACTIVE
    }
}

fn load(dir: &Path) -> Value {
    fs::read(dir.join(RECORD_FILE)).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}))
}

fn save(dir: &Path, saved: &Value) -> Result<(), String> {
    let path = dir.join(RECORD_FILE);
    if saved.as_object().is_some_and(|o| o.is_empty()) { return fs::remove_file(&path).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) }).map_err(|e| e.to_string()); }
    let tmp = dir.join(format!(".{RECORD_FILE}.{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let write = || -> std::io::Result<()> {
        std::io::Write::write_all(&mut options.open(&tmp)?, saved.to_string().as_bytes())?;
        fs::rename(&tmp, &path)
    };
    write().map_err(|e| { let _ = fs::remove_file(&tmp); e.to_string() })
}

/// Read-modify-write of the record under the owner lock.
fn update(dir: &Path, change: impl FnOnce(&mut Value)) -> Result<(), String> {
    let _lock = OwnerLock::acquire(dir)?;
    let mut saved = load(dir);
    change(&mut saved);
    save(dir, &saved)
}

fn how_ended(run: Option<&Value>) -> Option<&'static str> {
    let run = run?.as_object()?;
    if run.get("fault").is_some_and(Value::is_object) { return Some("unhandled_panic"); }
    // No panic was recorded: the process was killed or the machine went down; only the boot id tells them apart.
    let boot = boot_id();
    let pid = u32::try_from(run.get("pid")?.as_u64()?).ok().filter(|p| *p > 0)?;
    if boot.is_empty() || run.get("boot_id")?.as_str()? != boot { return None; }
    (pid == std::process::id() || !pid_is_alive(pid)).then_some("unclean_exit")
}

struct Active { id: u64, thread: thread::ThreadId, dir: PathBuf, flag: Arc<AtomicBool>, started: Instant }
static ACTIVE: Mutex<Vec<Active>> = Mutex::new(Vec::new());
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static HOOK: Once = Once::new();

/// Installed once and chained; it only acts for a thread that currently owns a [`RunGuard`].
fn install_hook() {
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let me = thread::current().id();
            let owner = ACTIVE.lock().ok().and_then(|a| a.iter().rev().find(|g| g.thread == me).map(|g| (g.dir.clone(), g.flag.clone(), g.started)));
            if let Some((dir, flag, started)) = owner {
                flag.store(true, Ordering::SeqCst);
                let file = info.location().map_or("unknown", |l| l.file().rsplit(['/', '\\']).next().unwrap_or("unknown"));
                let location = format!("{}:{}", sanitize_link_tag(file, "unknown", 48), info.location().map_or(0, |l| l.line()));
                let _ = update(&dir, |saved| {
                    if let Some(run) = saved.get_mut("run").and_then(Value::as_object_mut) {
                        run.insert("fault".into(), json!({ "cause": "panic", "location": location }));
                        run.insert("uptime_seconds".into(), json!(started.elapsed().as_secs()));
                    }
                });
            }
            previous(info); // the panic message goes to stderr only, never into the record
        }));
    });
}

/// Marks the current run in the state directory; dropping it normally ends the run cleanly.
pub struct RunGuard { dir: PathBuf, id: u64, active: bool, panic_recorded: Arc<AtomicBool> }

impl RunGuard {
    /// Turns the previous run's leftover record into a pending report (if it crashed) and records this run.
    /// Never fails: when reporting is disabled or the state directory is unusable the guard is inert.
    pub fn begin(state_dir: &Path, version: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let mut guard = Self { dir: state_dir.to_owned(), id, active: false, panic_recorded: Arc::new(AtomicBool::new(false)) };
        if !enabled() { return guard; }
        let version: String = version.chars().filter(char::is_ascii_graphic).take(31).collect();
        let recorded = update(state_dir, |saved| {
            let previous = saved.get("run").cloned();
            let mut count = 0;
            if let (Some(reason), Some(prev)) = (how_ended(previous.as_ref()), previous.as_ref()) {
                count = (prev["count"].as_u64().unwrap_or(0) + 1).min(MAX_CONSECUTIVE);
                let mut report = json!({ "schema_version": 1, "kind": "crash", "reason": reason, "consecutive_count": count });
                if reason == "unhandled_panic" {
                    report["uptime_seconds"] = prev["uptime_seconds"].clone();
                    report["location"] = prev["fault"]["location"].clone();
                }
                saved["pending"] = report;
            }
            saved["run"] = json!({ "boot_id": boot_id(), "pid": std::process::id(), "version": version, "count": count });
        });
        if recorded.is_ok() {
            install_hook();
            if let Ok(mut active) = ACTIVE.lock() {
                active.push(Active { id, thread: thread::current().id(), dir: state_dir.to_owned(), flag: guard.panic_recorded.clone(), started: Instant::now() });
                guard.active = true;
            }
        }
        guard
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if !self.active { return; }
        if let Ok(mut active) = ACTIVE.lock() { active.retain(|g| g.id != self.id); }
        // A panic (unwinding or already recorded by the hook) must keep its record for the next run.
        if thread::panicking() || self.panic_recorded.load(Ordering::SeqCst) { return; }
        let _ = update(&self.dir, |saved| {
            if saved["run"]["pid"].as_u64() == Some(u64::from(std::process::id())) {
                if let Some(object) = saved.as_object_mut() { object.remove("run"); }
            }
        });
    }
}

/// The `link.error_report` frame waiting to be sent, if any.
pub fn pending_report(state_dir: &Path) -> Option<EndpointLinkErrorReportFrame> {
    if !enabled() { return None; }
    let saved = { let _lock = OwnerLock::acquire(state_dir).ok()?; load(state_dir) };
    let pending = saved.get("pending")?.as_object()?;
    let reason = pending.get("reason")?.as_str().filter(|r| matches!(*r, "unhandled_panic" | "unclean_exit"))?;
    let location = pending.get("location").and_then(Value::as_str).filter(|l| l.len() <= 64 && l.chars().all(|c| c.is_ascii_alphanumeric() || "_-.:".contains(c)));
    let summary = match (reason, location) {
        ("unhandled_panic", Some(l)) => format!("service ended after panic at {l}"),
        ("unhandled_panic", None) => "service ended after panic".to_owned(),
        _ => "service ended without a clean exit".to_owned(),
    };
    let mut frame = EndpointLinkErrorReportFrame::new_sanitized("crash", reason, &summary);
    frame.consecutive_count = pending.get("consecutive_count").and_then(Value::as_u64).map(|n| n.clamp(1, MAX_CONSECUTIVE) as u32);
    frame.uptime_seconds = pending.get("uptime_seconds").and_then(Value::as_u64).map(|n| n.min(1_000_000_000));
    enforce_report_budget(&mut frame);
    Some(frame)
}

/// Drops the pending report after it was handed to the transport.
pub fn mark_sent(state_dir: &Path) {
    let _ = update(state_dir, |saved| {
        if let Some(object) = saved.as_object_mut() { object.remove("pending"); }
    });
}
