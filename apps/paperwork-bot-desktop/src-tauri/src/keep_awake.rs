// Portions adapted from get-bb/bb (plugins/keep-awake/host.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

// The guard is driven by the `tauri-app` tray controller only; keep the default smoke-CLI build warning-free.
#![cfg_attr(not(feature = "tauri-app"), allow(dead_code))]

//! Cross-platform sleep inhibitor adapted from bb's keep-awake host entry, `std` only: one inhibitor
//! child per guard, restarted by a supervisor thread with exponential backoff (1s → 60s), reset after
//! a healthy run. `Drop` kills and reaps the child, so no inhibitor process outlives the guard.

use std::{process::{Child, Command, Stdio}, sync::{Arc, Mutex, MutexGuard, PoisonError}, thread::{self, JoinHandle}, time::{Duration, Instant}};

pub const KEEP_AWAKE_INITIAL_BACKOFF_MS: u64 = 1_000;
pub const KEEP_AWAKE_MAX_BACKOFF_MS: u64 = 60_000;
pub const KEEP_AWAKE_HEALTHY_RESET_MS: u64 = 10_000;
const SUPERVISOR_TICK: Duration = Duration::from_millis(250);
const WINDOWS_AWAKE_STATE: u32 = 0x8000_0001;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeepAwakeCommand { pub program: String, pub args: Vec<String> }

impl KeepAwakeCommand {
    /// Pure platform → inhibitor command mapping; `None` when the OS is unsupported.
    pub fn for_platform(os: &str, pid: u32) -> Option<Self> {
        match os {
            "macos" => Some(Self::of("/usr/bin/caffeinate", &["-i", "-w", &pid.to_string()])),
            "windows" => Some(Self::of("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", &windows_script(pid)])),
            "linux" => Some(Self::of("systemd-inhibit", &["--what=idle", "--who=paperwork-bot", "--why=Keep bot awake", "--mode=block", "sleep", "infinity"])),
            _ => None,
        }
    }

    fn of(program: &str, args: &[&str]) -> Self {
        Self { program: program.to_string(), args: args.iter().map(|arg| arg.to_string()).collect() }
    }
}

fn windows_script(pid: u32) -> String {
    [
        "$ErrorActionPreference = 'Stop'",
        "$power = Add-Type -Name KeepAwake -Namespace PaperworkBot -PassThru -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
        &format!("if ($power::SetThreadExecutionState({WINDOWS_AWAKE_STATE:#x}) -eq 0) {{ exit 1 }}"),
        &format!("Wait-Process -Id {pid}"),
    ].join("; ")
}

/// Restart delay for a failed `attempt` (0-based): 1s, 2s, 4s, ... capped at 60s; never overflows.
pub fn next_backoff_ms(attempt: u32) -> u64 {
    KEEP_AWAKE_INITIAL_BACKOFF_MS.saturating_mul(1u64 << attempt.min(32)).min(KEEP_AWAKE_MAX_BACKOFF_MS)
}

/// `enabled` is the requested toggle state; `running` means an inhibitor child is alive right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct KeepAwakeStatus { pub enabled: bool, pub running: bool, pub supported: bool }

#[derive(Default)]
struct State { child: Option<Child>, started_at: Option<Instant>, enabled: bool, stopped: bool, backoff_attempt: u32, restart_at: Option<Instant> }

struct Inner { command: Option<KeepAwakeCommand>, state: Mutex<State> }

pub struct KeepAwakeGuard { inner: Arc<Inner>, supervisor: Option<JoinHandle<()>> }

impl KeepAwakeGuard {
    /// Builds the guard for the current process; `Err` only when the supervisor thread cannot start.
    #[cfg_attr(not(feature = "tauri-app"), allow(dead_code))]
    pub fn new() -> Result<Self, String> {
        Self::with_command(KeepAwakeCommand::for_platform(std::env::consts::OS, std::process::id()))
    }
    fn with_command(command: Option<KeepAwakeCommand>) -> Result<Self, String> {
        let inner = Arc::new(Inner { command, state: Mutex::new(State::default()) });
        let supervisor = thread::Builder::new().name("keep-awake-supervisor".into())
            .spawn({ let inner = Arc::clone(&inner); move || supervise(inner) })
            .map_err(|error| format!("cannot start keep-awake supervisor thread: {error}"))?;
        Ok(Self { inner, supervisor: Some(supervisor) })
    }
    pub fn status(&self) -> KeepAwakeStatus {
        KeepAwakeStatus { enabled: self.is_enabled(), running: self.child_pid().is_some(), supported: self.inner.command.is_some() }
    }
    pub fn is_enabled(&self) -> bool { self.lock().enabled }
    pub fn child_pid(&self) -> Option<u32> { self.lock().child.as_ref().map(Child::id) }

    /// Requests keep-awake on/off. `Ok` carries the resulting enabled flag; `Err` explains why the
    /// inhibitor could not be started (unsupported OS or spawn failure), leaving keep-awake off.
    pub fn set_enabled(&self, enabled: bool) -> Result<bool, String> {
        let mut state = self.lock();
        if enabled && self.inner.command.is_none() {
            return Err("keep-awake is not supported on this platform".to_string());
        }
        state.enabled = enabled;
        state.backoff_attempt = 0;
        state.restart_at = None;
        if !enabled { stop_child(&mut state); return Ok(false); }
        reconcile(&mut state, self.inner.command.as_ref()).inspect_err(|_| stop_child(&mut state))?;
        Ok(true)
    }

    /// Idempotent: stops the supervisor loop, kills and reaps the child. Also run from `Drop`.
    pub fn shutdown(&self) { let mut state = self.lock(); state.stopped = true; stop_child(&mut state); }
    fn lock(&self) -> MutexGuard<'_, State> { self.inner.state.lock().unwrap_or_else(PoisonError::into_inner) }
}

impl Drop for KeepAwakeGuard {
    fn drop(&mut self) {
        self.shutdown();
        if let Some(supervisor) = self.supervisor.take() { let _ = supervisor.join(); }
    }
}

/// Disables keep-awake and kills + reaps the child; `kill` failing on an already-exited child is fine.
fn stop_child(state: &mut State) {
    state.enabled = false;
    state.started_at = None;
    state.restart_at = None;
    if let Some(mut child) = state.child.take() { let _ = (child.kill(), child.wait()); }
}

fn schedule_restart(state: &mut State, now: Instant) {
    let delay = next_backoff_ms(state.backoff_attempt);
    state.backoff_attempt = state.backoff_attempt.saturating_add(1);
    state.restart_at = Some(now + Duration::from_millis(delay));
}

/// Single maintenance pass under the lock: reap a dead child (scheduling a backoff restart, reset
/// when it had been healthy), then spawn when enabled, unstopped and not backing off.
fn reconcile(state: &mut State, command: Option<&KeepAwakeCommand>) -> Result<(), String> {
    let now = Instant::now();
    let exited = state.child.as_mut().is_some_and(|child| !matches!(child.try_wait(), Ok(None)));
    if exited {
        state.child = None;
        let healthy = state.started_at.is_some_and(|at| now.duration_since(at).as_millis() as u64 >= KEEP_AWAKE_HEALTHY_RESET_MS);
        if healthy { state.backoff_attempt = 0; }
        schedule_restart(state, now);
    }
    let backing_off = state.restart_at.is_some_and(|at| now < at);
    if state.stopped || !state.enabled || state.child.is_some() || backing_off { return Ok(()); }
    let Some(command) = command else { return Ok(()) };
    let spawned = Command::new(&command.program).args(&command.args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    spawned
        .map(|child| { state.child = Some(child); state.started_at = Some(now); })
        .map_err(|error| { schedule_restart(state, now); format!("cannot start {}: {error}", command.program) })
}

fn supervise(inner: Arc<Inner>) {
    loop {
        thread::sleep(SUPERVISOR_TICK);
        let mut state = inner.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.stopped { break; }
        let _ = reconcile(&mut state, inner.command.as_ref());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(program: &str, args: &[&str]) -> KeepAwakeCommand {
        KeepAwakeCommand { program: program.into(), args: args.iter().map(|a| a.to_string()).collect() }
    }

    const LINUX_ARGS: &[&str] = &["--what=idle", "--who=paperwork-bot", "--why=Keep bot awake", "--mode=block", "sleep", "infinity"];

    #[cfg(unix)]
    fn process_exists(pid: u32) -> bool {
        Command::new("ps").arg("-p").arg(pid.to_string()).output().map(|out| out.status.success()).unwrap_or(true)
    }

    #[test]
    fn command_specs_match_platform_catalog() {
        assert_eq!(KeepAwakeCommand::for_platform("macos", 42), Some(cmd("/usr/bin/caffeinate", &["-i", "-w", "42"])));
        let windows = KeepAwakeCommand::for_platform("windows", 4242).unwrap();
        assert!(windows.program == "powershell.exe" && windows.args[..3] == ["-NoProfile", "-NonInteractive", "-Command"]);
        let script = &windows.args[3];
        assert!(script.contains("SetThreadExecutionState(0x80000001)") && script.ends_with("Wait-Process -Id 4242"));
        assert_eq!(KeepAwakeCommand::for_platform("linux", 1), Some(cmd("systemd-inhibit", LINUX_ARGS)));
        assert_eq!(KeepAwakeCommand::for_platform("freebsd", 1), None);
    }

    #[test]
    fn backoff_is_exponential_and_capped() {
        let schedule: Vec<u64> = (0..=7).map(next_backoff_ms).collect();
        assert_eq!(schedule, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
        assert_eq!((next_backoff_ms(40), next_backoff_ms(u32::MAX)), (60_000, 60_000));
    }

    #[test]
    fn disabled_or_unsupported_guard_is_a_no_op_and_drop_safe() {
        let unsupported = KeepAwakeGuard::with_command(None).unwrap();
        assert!(!unsupported.status().supported && !unsupported.is_enabled());
        assert!(unsupported.set_enabled(true).unwrap_err().contains("not supported") && !unsupported.is_enabled());
        let guard = KeepAwakeGuard::with_command(Some(cmd("/nonexistent/keep-awake", &[]))).unwrap();
        assert_eq!(guard.set_enabled(false), Ok(false));
        assert!(guard.set_enabled(true).unwrap_err().contains("/nonexistent/keep-awake") && !guard.is_enabled());
        assert_eq!(guard.child_pid(), None);
        unsupported.shutdown();
        guard.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn guard_stops_and_reaps_the_inhibitor_child() {
        let guard = KeepAwakeGuard::with_command(Some(cmd("sleep", &["60"]))).unwrap();
        assert!(guard.child_pid().is_none(), "a disabled guard never spawns");
        assert_eq!(guard.set_enabled(true), Ok(true));
        let pid = guard.child_pid().expect("inhibitor child running");
        assert!(process_exists(pid) && guard.status() == KeepAwakeStatus { enabled: true, running: true, supported: true });
        assert_eq!(guard.set_enabled(false), Ok(false));
        assert!(!process_exists(pid) && guard.child_pid().is_none());
        assert_eq!(guard.set_enabled(true), Ok(true));
        let pid = guard.child_pid().unwrap();
        drop(guard);
        assert!(!process_exists(pid));
    }

    #[cfg(unix)]
    #[test]
    fn dead_child_is_restarted_only_after_backoff() {
        let command = cmd("sh", &["-c", "exit 0"]);
        let mut state = State { enabled: true, ..State::default() };
        for _ in 0..200 {
            reconcile(&mut state, Some(&command)).unwrap();
            if state.child.is_none() { break; }
            thread::sleep(Duration::from_millis(10));
        }
        reconcile(&mut state, Some(&command)).unwrap();
        let wait = state.restart_at.expect("exit scheduled a backoff restart").saturating_duration_since(Instant::now());
        assert!(state.child.is_none() && state.backoff_attempt == 1, "no immediate respawn; attempt advances");
        assert!(wait <= Duration::from_millis(1_000), "first restart waits 1s, got {wait:?}");
    }
}
