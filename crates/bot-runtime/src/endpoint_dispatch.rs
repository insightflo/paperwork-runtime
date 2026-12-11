//! Remote task dispatch for the personal endpoint bot. Maps serialized endpoint task
//! requests onto the fail-closed `local_tools` execution engine (grant confinement,
//! size/time caps clamped here and never widened), and persists results in an offline
//! JSONL outbox that survives crashes and de-duplicates on ack. Shell tasks pass the 2-layer
//! command guard fail-closed; `execute_endpoint_task_guarded` additionally honors a bound,
//! single-use approval attestation (a hard `Deny` is never overridable).

use paperwork_bot_runtime::audit_chain::AuditPayloadMeta;
use paperwork_bot_runtime::command_guard::{
    compose_shell_command, evaluate_command, verify_approval_attestation, ApprovalContext, ConsumedApprovals,
    EndpointApprovalAttestation, GuardEffect, ShellGuardInput,
};
use paperwork_bot_runtime::command_guard_scope::{evaluate_destructive_scope, ScopeEffect};
use paperwork_bot_runtime::dropin_commands::{DropinCatalog, DROPIN_COMMAND_PREFIX, DROPIN_REFUSED};
use paperwork_bot_runtime::local_tools::{
    detect_local_clis, list_local_dir, read_local_file, resolve_confined_path, run_local_shell, run_local_shell_guarded,
    write_local_file, FolderGrant, ShellExecResult,
};
use paperwork_bot_runtime::token::sha256_hex;
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Hard cap applied to `ReadFile.max_bytes` (also the default): 256 KiB.
pub const MAX_READ_BYTES: usize = 256 * 1024;
/// Hard cap applied to `ListDir.max_entries` (also the default).
pub const MAX_LIST_ENTRIES: usize = 500;
/// Hard cap applied to `RunShell.timeout_ms` (also the default): 120 s in ms.
pub const MAX_TIMEOUT_MS: u64 = 120_000;
/// stdout/stderr truncation cap handed to `run_local_shell`.
pub const MAX_SHELL_OUTPUT_BYTES: usize = 256 * 1024;

/// A remote endpoint task addressed to this bot, tagged on the wire as `{"kind": ...}`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EndpointTaskRequest {
    ReadFile { path: String, max_bytes: Option<usize> },
    WriteFile { path: String, content: String },
    ListDir { path: String, max_entries: Option<usize> },
    RunShell { cwd: String, command: String, timeout_ms: Option<u64> },
    /// Drop-in call; only [`execute_endpoint_task_with_dropins`] runs it.
    RunDropin { cwd: String, command: String, args: Vec<String> },
    DetectClis,
}

/// Outcome of one dispatched endpoint task, persisted verbatim in the offline outbox.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EndpointTaskResult {
    pub task_id: String,
    pub ok: bool,
    pub output: serde_json::Value,
    pub error: Option<String>,
}

/// Dispatches `req` through the fail-closed `local_tools` engine using `grants`. Engine
/// denials (escape, read-only, command guard) and errors surface as `ok: false` results
/// carrying the engine's error code — never panics and never widens granted access. Shell
/// commands that need approval are refused here; use [`execute_endpoint_task_guarded`].
pub fn execute_endpoint_task(task_id: &str, grants: &[FolderGrant], req: &EndpointTaskRequest) -> EndpointTaskResult {
    let outcome = match req {
        EndpointTaskRequest::ReadFile { path, max_bytes } =>
            read_local_file(grants, Path::new(path), max_bytes.unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES)).map(serde_json::Value::String),
        EndpointTaskRequest::WriteFile { path, content } => write_local_file(grants, Path::new(path), content.as_bytes())
            .map(|written| serde_json::Value::String(written.to_string_lossy().into_owned())),
        EndpointTaskRequest::ListDir { path, max_entries } =>
            list_local_dir(grants, Path::new(path), max_entries.unwrap_or(MAX_LIST_ENTRIES).min(MAX_LIST_ENTRIES))
                .map(|entries| serde_json::to_value(entries).unwrap_or(serde_json::Value::Null)),
        EndpointTaskRequest::RunShell { cwd, command, timeout_ms } => run_local_shell_guarded(
            grants, Path::new(cwd), command, &ShellGuardInput::default(),
            timeout_ms.unwrap_or(MAX_TIMEOUT_MS).min(MAX_TIMEOUT_MS), MAX_SHELL_OUTPUT_BYTES,
        ).map(shell_value),
        EndpointTaskRequest::RunDropin { .. } => Err(DROPIN_REFUSED.into()),
        EndpointTaskRequest::DetectClis => Ok(detect_clis_output()),
    };
    task_result(task_id, outcome)
}

fn shell_value(exec: ShellExecResult) -> serde_json::Value {
    serde_json::to_value(exec).unwrap_or(serde_json::Value::Null)
}

fn task_result(task_id: &str, outcome: Result<serde_json::Value, String>) -> EndpointTaskResult {
    match outcome {
        Ok(output) => EndpointTaskResult { task_id: task_id.to_string(), ok: true, output, error: None },
        Err(error) => EndpointTaskResult { task_id: task_id.to_string(), ok: false, output: serde_json::Value::Null, error: Some(error) },
    }
}

/// Identity and approval evidence bound to one guarded task execution.
#[allow(dead_code)] // used by the runner; path-included test targets skip it
pub struct GuardedRun<'a> {
    pub company_id: &'a str,
    pub device_id: &'a str,
    pub token_hash_hex: &'a str,
    pub attestation: Option<&'a EndpointApprovalAttestation>,
    pub request_context: Option<&'a str>,
    pub consumed: &'a ConsumedApprovals,
    pub now_ms: u64,
}

/// Like [`execute_endpoint_task`], but a shell command that only `RequireApproval` runs when
/// `run.attestation` verifies (MAC, TTL, command/cwd binding, single use). A hard `Deny` is
/// never overridable. Returns the result plus the redacted-on-write audit metadata.
#[allow(dead_code)] // used by the runner; path-included test targets skip it
pub fn execute_endpoint_task_guarded(
    task_id: &str, grants: &[FolderGrant], req: &EndpointTaskRequest, run: &GuardedRun,
) -> (EndpointTaskResult, AuditPayloadMeta) {
    let EndpointTaskRequest::RunShell { cwd, command, timeout_ms } = req else {
        return (execute_endpoint_task(task_id, grants, req), AuditPayloadMeta::default());
    };
    // A raw shell request never impersonates a drop-in: the prefix is refused before any guard or `sh -c`.
    if command.trim_start().starts_with(DROPIN_COMMAND_PREFIX) { return (task_result(task_id, Err(DROPIN_REFUSED.into())), AuditPayloadMeta::default()); }
    let roots: Vec<String> = grants.iter().map(|g| g.path.to_string_lossy().into_owned()).collect();
    let layer1 = evaluate_command(command, cwd, &roots.iter().map(String::as_str).collect::<Vec<_>>(), run.request_context);
    let layer2 = evaluate_destructive_scope(command, cwd, run.request_context);
    let (mut effect, mut reason) = (layer1.effect, layer1.reason.clone());
    // Fail-closed merge, precedence Deny > RequireApproval > Allow, BEFORE any attestation:
    // a Layer-2 Deny can never be lifted; a Layer-2 RequireApproval always needs approval.
    match layer2 {
        Some(ScopeEffect::Deny) if effect != GuardEffect::Deny => (effect, reason) = (GuardEffect::Deny, "scope_expansion_ancestor: destructive scope guard".into()),
        Some(ScopeEffect::RequireApproval(code)) if effect == GuardEffect::Allow => (effect, reason) = (GuardEffect::RequireApproval, format!("{code}: destructive scope guard")),
        _ => {}
    }
    if let (GuardEffect::RequireApproval, Some(att)) = (effect, run.attestation) {
        let ctx = ApprovalContext { company_id: run.company_id, device_id: run.device_id, task_id, token_hash_hex: run.token_hash_hex, now_ms: run.now_ms };
        match verify_approval_attestation(att, &ctx, command, cwd, run.consumed) {
            Ok(()) => (effect, reason) = (GuardEffect::Allow, format!("{reason} | approved by grant {}", att.grant_id)),
            Err(e) => reason = format!("{reason} | attestation rejected: {e}"),
        }
    }
    let reason: String = reason.chars().take(256).collect();
    let meta = AuditPayloadMeta {
        params_sha256: Some(sha256_hex(command)),
        payload_bytes: Some(command.len() as u64),
        guard_layer1: Some(format!("{:?}", layer1.effect)),
        guard_layer2: Some(layer2.map_or_else(|| "n/a".into(), |l| format!("{l:?}"))),
        guard_reason: Some(reason.clone()),
    };
    let outcome = match effect {
        GuardEffect::Allow => run_local_shell(grants, Path::new(cwd), command, timeout_ms.unwrap_or(MAX_TIMEOUT_MS).min(MAX_TIMEOUT_MS), MAX_SHELL_OUTPUT_BYTES).map(shell_value),
        _ => Err(reason),
    };
    (task_result(task_id, outcome), meta)
}

/// [`execute_endpoint_task_guarded`] plus the owner's drop-in catalog (an empty catalog registers nothing).
#[allow(dead_code)] // used by the runner; path-included test targets skip it
pub fn execute_endpoint_task_with_dropins(
    task_id: &str, grants: &[FolderGrant], req: &EndpointTaskRequest, run: &GuardedRun, dropins: &DropinCatalog,
) -> (EndpointTaskResult, AuditPayloadMeta) {
    match req {
        EndpointTaskRequest::RunDropin { cwd, command, args } => execute_dropin(task_id, grants, (cwd, command, args), run, dropins),
        _ => execute_endpoint_task_guarded(task_id, grants, req, run),
    }
}

/// Narrow shell-guard exemption: (1) exact prefix + valid name, (2) registered in the owner-only `commands.d/`, (3) one typed
/// JSON-object arg (+ a valid unreplayed attestation if `require_approval`), (4) direct exec, no shell. Else fail closed, never `sh -c`.
fn execute_dropin(task_id: &str, grants: &[FolderGrant], (cwd, command, args): (&str, &str, &[String]), run: &GuardedRun, dropins: &DropinCatalog) -> (EndpointTaskResult, AuditPayloadMeta) {
    let line = compose_shell_command(command, args).unwrap_or_else(|_| command.to_owned());
    let outcome = (|| {
        let (cmd, params) = dropins.resolve(command, args)?;
        if cmd.require_approval {
            let ctx = ApprovalContext { company_id: run.company_id, device_id: run.device_id, task_id, token_hash_hex: run.token_hash_hex, now_ms: run.now_ms };
            verify_approval_attestation(run.attestation.ok_or("dropin_requires_approval")?, &ctx, &line, cwd, run.consumed).map_err(|e| format!("dropin_approval_rejected: {e}"))?;
        }
        cmd.run(&params, &resolve_confined_path(grants, Path::new(cwd), true)?)
    })();
    let meta = AuditPayloadMeta { params_sha256: Some(sha256_hex(&line)), payload_bytes: Some(line.len() as u64), guard_layer1: Some("dropin".into()), guard_layer2: Some("n/a".into()), guard_reason: Some(outcome.as_ref().map_or_else(|e| e.chars().take(256).collect(), |_| "registered_dropin".to_string())) };
    (task_result(task_id, outcome), meta)
}

/// Parses a polled endpoint task into a request. `shell_exec` args are appended to the command
/// as quoted words so the command guard evaluates the one complete line that will run.
#[allow(dead_code)] // used by the runner; path-included test targets skip it
pub fn task_request(value: &serde_json::Value) -> Result<EndpointTaskRequest, String> {
    let kind = value["kind"].as_str().ok_or("missing task kind")?;
    let path = value.get("targetPath").and_then(serde_json::Value::as_str).unwrap_or("");
    if kind != "detect_clis" && (path.is_empty() || Path::new(path).components().any(|c| c == Component::ParentDir)) {
        return Err("path_outside_allowed_folders".into());
    }
    let required = |key: &str| value[key].as_str().map(str::to_owned).ok_or_else(|| format!("missing {key}"));
    Ok(match kind {
        "read_file" => EndpointTaskRequest::ReadFile { path: path.into(), max_bytes: None },
        // The live enqueue DTO carries args, not content: one arg is the complete file body.
        "write_file" => EndpointTaskRequest::WriteFile { path: path.into(), content: value.get("content")
            .and_then(serde_json::Value::as_str).or_else(|| value["args"].as_array().filter(|a| a.len() == 1)
                .and_then(|a| a[0].as_str())).ok_or("missing write content")?.into() },
        "list_dir" => EndpointTaskRequest::ListDir { path: path.into(), max_entries: None },
        "shell_exec" => {
            let args = match value.get("args") {
                Some(args) => args.as_array().ok_or("invalid task args")?.iter()
                    .map(|a| a.as_str().map(str::to_owned).ok_or("invalid task arg")).collect::<Result<Vec<_>, _>>()?,
                None => Vec::new(),
            };
            let command = required("command")?;
            if command.starts_with(DROPIN_COMMAND_PREFIX) { return Ok(EndpointTaskRequest::RunDropin { cwd: path.into(), command, args }); }
            EndpointTaskRequest::RunShell { cwd: path.into(), command: compose_shell_command(&command, &args)?, timeout_ms: None }
        }
        "detect_clis" => EndpointTaskRequest::DetectClis,
        _ => return Err("unsupported endpoint task".into()),
    })
}

/// Serializes probed CLIs to JSON. `DetectedCli` in `local_tools` has no `Serialize` impl
/// on purpose, so this outbox wire-format mapping lives here, next to its consumers.
fn detect_clis_output() -> serde_json::Value {
    serde_json::Value::Array(detect_local_clis().into_iter().map(|cli| serde_json::json!({
        "id": cli.id, "binary": cli.binary, "available": cli.available,
        "path": cli.path.as_ref().map(|p| p.to_string_lossy().into_owned()),
    })).collect())
}

/// Offline JSONL outbox for endpoint task results produced while the bot is disconnected
/// from its server. One JSON object per line, appended atomically; entries stay pending
/// until explicitly acked, after which they can never be loaded again.
pub struct OfflineResultQueue;

impl OfflineResultQueue {
    /// Appends exactly one JSON line for `result` in a single append-mode write (atomic
    /// w.r.t. other appenders), keeping the queue file owner-only (`0600`) on Unix.
    pub fn append_result(queue_path: &Path, result: &EndpointTaskResult) -> Result<(), String> {
        let mut line = serde_json::to_string(result).map_err(|e| format!("result_serialize_failed: {e}"))?;
        line.push('\n');
        let mut file = OpenOptions::new().create(true).append(true).open(queue_path)
            .map_err(|e| format!("queue_open_failed: {e}"))?;
        #[cfg(unix)]
        file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(|e| format!("queue_perms_failed: {e}"))?;
        let bytes = line.as_bytes();
        let written = file.write(bytes).map_err(|e| format!("queue_append_failed: {e}"))?;
        if written != bytes.len() {
            return Err("queue_append_short_write".into());
        }
        Ok(())
    }

    /// Reads every valid pending result. A missing queue means nothing is pending; torn
    /// or unparseable lines (crash residue) are skipped, never surfaced as failures.
    pub fn load_pending(queue_path: &Path) -> Result<Vec<EndpointTaskResult>, String> {
        let content = match fs::read_to_string(queue_path) {
            Ok(content) => content,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("queue_read_failed: {e}")),
        };
        Ok(content.lines().filter(|l| !l.trim().is_empty()).filter_map(|l| serde_json::from_str(l).ok()).collect())
    }

    /// Removes every pending line whose `task_id` matches by rewriting the queue
    /// atomically (temp file + rename), so an acked result can never be redelivered.
    /// Idempotent: acking an unknown `task_id` is a no-op. The rewrite also compacts
    /// away unparseable crash-residue lines.
    pub fn ack_task(queue_path: &Path, task_id: &str) -> Result<(), String> {
        let pending = Self::load_pending(queue_path)?;
        if !pending.iter().any(|r| r.task_id == task_id) {
            return Ok(());
        }
        let mut body = String::new();
        for result in &pending {
            if result.task_id != task_id {
                let line = serde_json::to_string(result).map_err(|e| format!("result_serialize_failed: {e}"))?;
                body.push_str(&line);
                body.push('\n');
            }
        }
        write_queue_atomic(queue_path, body.as_bytes())
    }
}

static QUEUE_SEQ: AtomicUsize = AtomicUsize::new(0);

/// Atomically replaces `queue_path` with `body`: write a fresh temp file in the same
/// directory, then rename it over the queue so readers never observe a partial rewrite.
fn write_queue_atomic(queue_path: &Path, body: &[u8]) -> Result<(), String> {
    let parent = queue_path.parent().ok_or("invalid_queue_path")?;
    let temp = parent.join(format!(".result-queue-{}-{}.tmp", std::process::id(), QUEUE_SEQ.fetch_add(1, Ordering::Relaxed)));
    let write_body = || -> Result<(), String> {
        let mut file = OpenOptions::new().create(true).write(true).truncate(true).open(&temp)
            .map_err(|e| format!("queue_temp_open_failed: {e}"))?;
        #[cfg(unix)]
        file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(|e| format!("queue_perms_failed: {e}"))?;
        file.write_all(body).map_err(|e| format!("queue_temp_write_failed: {e}"))
    };
    if let Err(e) = write_body() {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    fs::rename(&temp, queue_path).map_err(|e| {
        let _ = fs::remove_file(&temp);
        format!("queue_rename_failed: {e}")
    })
}
