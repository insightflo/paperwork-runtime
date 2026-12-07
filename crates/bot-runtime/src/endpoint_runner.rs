//! Live endpoint wiring. Secrets travel over curl stdin, never argv or summaries.
use crate::client::{check_compatibility, BackoffConfig, ShutdownSignal};
use crate::endpoint_audit::{redact_sensitive, AuditEntry, AuditLogger};
use crate::endpoint_daemon::{DaemonConfig, DaemonExecutor, DaemonTask, DaemonTaskResult, DaemonTransport, EndpointDaemon};
use crate::endpoint_dispatch::{execute_endpoint_task, EndpointTaskRequest};
use crate::endpoint_http::{post_json, HttpTransportConfig};
use crate::endpoint_pairing::DeviceCredential;
use crate::endpoint_protocol::{AckTaskRequest, DetectedCli, EndpointUrls, HeartbeatRequest, PollTasksRequest};
use crate::local_tools::{detect_local_clis, FolderGrant, FolderMode};
use crate::tls::TlsConfig;
use crate::token::verify_token_sha256;
use crate::wss_client::{run_wss_loop, WssClientConfig, WssHandler};
use crate::wss_protocol::{endpoint_ws_path, EndpointLinkErrorReportFrame, EndpointWsHeartbeatFrame, SchemaInfo, ServerWsFrame};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, fs, path::{Component, Path, PathBuf}, sync::{Arc, Condvar, Mutex}, thread, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
const CANCEL_TTL: Duration = Duration::from_secs(600); const CANCEL_CAP: usize = 1024;
#[derive(Debug, Clone, Copy, PartialEq, Eq)] pub enum EndpointTransportMode { Auto, Wss, Http }
pub struct EndpointRunOptions { pub config_path: PathBuf, pub credential_path: PathBuf, pub token_file: PathBuf, pub audit_log: PathBuf,
    pub poll_ms: u64, pub heartbeat_ms: u64, pub max_ticks: Option<u64>, pub transport_mode: Option<EndpointTransportMode> }
#[derive(Default, Serialize)]
pub struct EndpointRunSummary { pub ticks: u64, pub heartbeats: usize, pub executed: usize, pub acked: usize,
    pub pending: usize, pub transport_errors: usize, pub dropped: usize }
pub struct HttpDaemonTransport { pub config: HttpTransportConfig, pub urls: EndpointUrls, pub device_id: String,
    pending_acks: HashSet<String> }
impl HttpDaemonTransport {
    fn post(&self, url: String, body: Value) -> Result<Value, String> {
        let response = post_json(&self.config, &url, &body.to_string())
            .map_err(|_| "endpoint HTTP transport failed".to_string())?;
        if !(200..300).contains(&response.status) { return Err(format!("endpoint HTTP {}", response.status)); }
        if response.body.trim().is_empty() { return Ok(Value::Null); }
        serde_json::from_str(&response.body).map_err(|_| "invalid endpoint JSON response".into())
    }
    fn company(&self) -> String { self.config.company_id.clone().unwrap_or_default() }
}
impl DaemonTransport for HttpDaemonTransport {
    fn send_heartbeat(&mut self, pending: usize, now: u64) -> Result<(), String> {
        let request = HeartbeatRequest { company_id: self.company(), pending_outbox_count: pending as u64,
            timestamp_ms: now, detected_clis: detect_local_clis().into_iter().filter(|c| c.available)
                .map(|c| DetectedCli::Name(c.id.into())).collect() };
        let mut body = serde_json::to_value(request).map_err(|_| "heartbeat serialization failed")?;
        // The live server's strict DTO does not accept the local clock field.
        if let Some(object) = body.as_object_mut() { object.remove("timestampMs"); }
        self.post(self.urls.heartbeat_url(&self.device_id)?, body).map(|_| ())
    }
    fn poll_tasks(&mut self, max: usize) -> Result<Vec<DaemonTask>, String> {
        if !self.pending_acks.is_empty() { return Ok(Vec::new()); }
        let request = PollTasksRequest { company_id: self.company(), limit: max.min(u32::MAX as usize) as u32 };
        let value = self.post(self.urls.poll_tasks_url(&self.device_id)?, json!(request))?;
        let tasks = value.get("tasks").unwrap_or(&value).as_array().ok_or("invalid endpoint tasks")?;
        tasks.iter().take(max).map(|v| {
            let id = v.get("taskId").and_then(Value::as_str).ok_or("missing taskId")?;
            self.urls.ack_task_url(&self.device_id, id)?;
            Ok(DaemonTask {
                task_id: id.into(), kind: v.get("kind").and_then(Value::as_str).ok_or("missing task kind")?.into(), payload: v.to_string(),
            })
        }).collect()
    }
    fn ack_result(&mut self, result: &DaemonTaskResult) -> Result<(), String> {
        let request = AckTaskRequest { company_id: self.company(), ok: result.ok,
            output: Some(result.output.clone()), error: result.error.clone(), duration_ms: 0 };
        let mut body = json!(request);
        if let Some(object) = body.as_object_mut() { object.remove("durationMs"); }
        let sent = self.post(self.urls.ack_task_url(&self.device_id, &result.task_id)?, body).map(|_| ());
        if sent.is_ok() { self.pending_acks.remove(&result.task_id); }
        else { self.pending_acks.insert(result.task_id.clone()); }
        sent
    }
}
pub struct LocalDaemonExecutor { pub grants: Vec<FolderGrant>, pub audit: AuditLogger,
    token: String, audit_failed: bool, cancelled: Arc<Mutex<HashMap<String, Instant>>> }
fn task_request(value: &Value) -> Result<EndpointTaskRequest, String> {
    let kind = value["kind"].as_str().ok_or("missing task kind")?;
    let path = value.get("targetPath").and_then(Value::as_str).unwrap_or("");
    if kind != "detect_clis" && (path.is_empty() || std::path::Path::new(path).components()
        .any(|c| c == Component::ParentDir)) { return Err("path_outside_allowed_folders".into()); }
    let required = |key: &str| value[key].as_str().map(str::to_owned).ok_or_else(|| format!("missing {key}"));
    let request = match kind {
        "read_file" => EndpointTaskRequest::ReadFile { path: path.into(), max_bytes: None },
        // The live enqueue DTO carries args, not content: one arg is the complete file body.
        "write_file" => EndpointTaskRequest::WriteFile { path: path.into(), content: value.get("content")
            .and_then(Value::as_str).or_else(|| value["args"].as_array().filter(|a| a.len() == 1)
                .and_then(|a| a[0].as_str())).ok_or("missing write content")?.into() },
        "list_dir" => EndpointTaskRequest::ListDir { path: path.into(), max_entries: None },
        "shell_exec" => {
            let mut command = required("command")?;
            if let Some(args) = value.get("args") {
                for arg in args.as_array().ok_or("invalid task args")? {
                    let arg = arg.as_str().ok_or("invalid task arg")?;
                    if cfg!(windows) {
                        if arg.contains(['"', '%', '!', '^', '&', '|', '<', '>', '\r', '\n', '\0']) {
                            return Err("unsafe Windows shell argument".into());
                        }
                        command.push_str(&format!(" \"{arg}\""));
                    } else { command.push_str(&format!(" '{}'", arg.replace('\'', "'\\''"))); }
                }
            }
            EndpointTaskRequest::RunShell { cwd: path.into(), command, timeout_ms: None }
        }
        "detect_clis" => EndpointTaskRequest::DetectClis,
        _ => return Err("unsupported endpoint task".into()),
    };
    Ok(request)
}
impl DaemonExecutor for LocalDaemonExecutor {
    fn execute(&mut self, task: &DaemonTask) -> DaemonTaskResult {
        if self.audit_failed { return DaemonTaskResult { task_id: task.task_id.clone(), ok: false,
            output: "null".into(), error: Some("endpoint audit write failed".into()) }; }
        if self.cancelled.lock().ok().is_some_and(|mut set| set.remove(&task.task_id).is_some_and(|t| t.elapsed() < CANCEL_TTL)) {
            let safe_cancel = |s: &str| redact_sensitive(&s.replace(&self.token, "[REDACTED]"));
            let entry = AuditEntry { timestamp_ms: now_ms(), task_id: safe_cancel(&task.task_id), action: safe_cancel(&task.kind),
                target_path: String::new(), allowed: false, exit_code: None, duration_ms: 0,
                summary: "task_cancelled_by_server".into() };
            if self.audit.append(&entry).is_err() { self.audit_failed = true; }
            return DaemonTaskResult { task_id: task.task_id.clone(), ok: false,
                output: "null".into(), error: Some("task_cancelled_by_server".into()) };
        }
        let start = Instant::now();
        let parsed = serde_json::from_str::<Value>(&task.payload).map_err(|_| "invalid task JSON".into());
        let outcome = parsed.as_ref().map_err(Clone::clone).and_then(task_request)
            .map(|request| execute_endpoint_task(&task.task_id, &self.grants, &request));
        let (mut ok, output, mut error) = match outcome {
            Ok(result) => (result.ok, result.output.to_string(), result.error),
            Err(e) => (false, "null".into(), Some(e)),
        };
        let safe = |s: &str| redact_sensitive(&s.replace(&self.token, "[REDACTED]"));
        let entry = AuditEntry { timestamp_ms: now_ms(), task_id: safe(&task.task_id), action: safe(&task.kind),
            target_path: safe(parsed.as_ref().ok().and_then(|v| v["targetPath"].as_str()).unwrap_or("")),
            allowed: ok, exit_code: None, duration_ms: start.elapsed().as_millis() as u64,
            summary: safe(&error.clone().unwrap_or_else(|| output.clone())) };
        if self.audit.append(&entry).is_err() {
            self.audit_failed = true; ok = false; error = Some("endpoint audit write failed".into());
        }
        DaemonTaskResult { task_id: task.task_id.clone(), ok,
            output: output.replace(&self.token, "[REDACTED]"), error: error.map(|e| safe(&e)) }
    }
}
/// Resolve existing ancestors too, so alias paths cannot overwrite credentials with audit data.
pub fn endpoint_file_path(path: &Path) -> Result<PathBuf, String> {
    if path.exists() { return fs::canonicalize(path).map_err(|_| "invalid endpoint file path".into()); }
    let absolute = std::path::absolute(path).map_err(|_| "invalid endpoint file path")?;
    let parent = absolute.parent().ok_or("invalid endpoint file parent")?;
    let name = absolute.file_name().ok_or("invalid endpoint filename")?;
    Ok(endpoint_file_path(parent)?.join(name))
}
fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
#[derive(Deserialize)]
struct Config { server_url: String, allowed_folders: Vec<String> }
#[derive(Deserialize)]
struct Credentials { #[serde(flatten)] identity: DeviceCredential, #[serde(rename = "companyId")] company_id: String }
pub fn run_endpoint_loop(opts: EndpointRunOptions) -> Result<EndpointRunSummary, String> {
    if opts.poll_ms == 0 || opts.heartbeat_ms == 0 { return Err("endpoint intervals must be positive".into()); }
    let audit_path = endpoint_file_path(&opts.audit_log)?;
    for protected in [&opts.config_path, &opts.credential_path, &opts.token_file] {
        if audit_path == endpoint_file_path(protected)? { return Err("audit path overlaps endpoint credentials or config".into()); }
    }
    let config: Config = serde_json::from_slice(&fs::read(&opts.config_path).map_err(|_| "cannot read endpoint config")?)
        .map_err(|_| "invalid endpoint config")?;
    let cred: Credentials = serde_json::from_slice(&fs::read(&opts.credential_path).map_err(|_| "cannot read endpoint credentials")?)
        .map_err(|_| "invalid endpoint credentials (re-pair to include companyId)")?;
    if cred.identity.is_expired(now_ms()) || config.server_url.trim_end_matches('/') != cred.identity.server_url.trim_end_matches('/') {
        return Err("expired credentials or server mismatch".into());
    }
    let token = match std::env::var("PAPERWORK_ENDPOINT_TOKEN") {
        Ok(token) => token,
        Err(std::env::VarError::NotPresent) => {
            let meta = fs::symlink_metadata(&opts.token_file).map_err(|_| "cannot read endpoint token file")?;
            if !meta.is_file() { return Err("endpoint token must be a regular file".into()); }
            #[cfg(unix)] {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o777 != 0o600 { return Err("endpoint token file must have 0600 permissions".into()); }
            }
            fs::read_to_string(&opts.token_file).map_err(|_| "cannot read endpoint token file")?.trim_end().into()
        }
        Err(_) => return Err("invalid endpoint token environment".into()),
    };
    crate::endpoint_protocol::build_auth_headers(&token, &cred.company_id)?;
    if !verify_token_sha256(&token, &cred.identity.token_hash) { return Err("endpoint token does not match credentials".into()); }
    let urls = EndpointUrls::new(&config.server_url)?;
    urls.heartbeat_url(&cred.identity.device_id)?;
    crate::service_install::validate_server_url(&config.server_url).map_err(|_| "invalid endpoint server URL")?;
    let grants = config.allowed_folders.iter().map(|raw| {
        let (path, mode) = match raw.rsplit_once(':') {
            Some((path, "rw")) => (path, FolderMode::Rw),
            Some((path, "ro")) => (path, FolderMode::Ro),
            _ => (raw.as_str(), FolderMode::Ro),
        };
        FolderGrant { path: PathBuf::from(path), mode }
    }).collect();
    // Check audit availability before polling any side-effecting task.
    let mut log_options = fs::OpenOptions::new();
    log_options.create(true).append(true);
    #[cfg(unix)] {
        use std::os::unix::fs::OpenOptionsExt;
        log_options.mode(0o600);
    }
    log_options.open(&opts.audit_log).map_err(|_| "endpoint audit open failed")?;
    let use_wss = resolve_endpoint_wss(&config.server_url, opts.transport_mode, opts.max_ticks.is_some());
    let cancelled = Arc::new(Mutex::new(HashMap::new()));
    let (wake, wss_shutdown, wss_thread) = start_endpoint_wss_wake(use_wss, config.server_url.clone(),
        cred.identity.device_id.clone(), cred.company_id.clone(), token.clone(), opts.heartbeat_ms, cancelled.clone());
    let mut transport = HttpDaemonTransport { urls, pending_acks: HashSet::new(), device_id: cred.identity.device_id,
        config: HttpTransportConfig { server_url: config.server_url, timeout_secs: 15,
            company_id: Some(cred.company_id), device_token: Some(token.clone()) } };
    let mut executor = LocalDaemonExecutor { grants, audit: AuditLogger::new(opts.audit_log, 4 * 1024 * 1024), token, audit_failed: false, cancelled };
    let mut daemon = EndpointDaemon::new(DaemonConfig { poll_batch_size: 16,
        heartbeat_interval_ms: opts.heartbeat_ms, max_outbox_entries: 1024 });
    let mut summary = EndpointRunSummary::default();
    while opts.max_ticks.is_none_or(|n| summary.ticks < n) {
        let report = daemon.tick(now_ms(), &mut transport, &mut executor);
        if executor.audit_failed {
            wss_shutdown.trigger();
            if let Some(h) = wss_thread { let _ = h.join(); }
            return Err("endpoint audit write failed".into());
        }
        summary.ticks += 1; summary.heartbeats += usize::from(report.heartbeat_sent);
        summary.executed += report.executed_count; summary.acked += report.acked_count + report.flushed_count;
        summary.pending = report.buffered_count; summary.transport_errors += report.transport_errors.len();
        summary.dropped = daemon.dropped_count();
        if opts.max_ticks.is_none_or(|n| summary.ticks < n) { wait_for_poll_or_wake(&wake, Duration::from_millis(opts.poll_ms)); }
    }
    wss_shutdown.trigger();
    if let Some(h) = wss_thread { let _ = h.join(); }
    Ok(summary)
}
fn resolve_endpoint_wss(server_url: &str, mode: Option<EndpointTransportMode>, has_max_ticks: bool) -> bool {
    match mode.unwrap_or(if has_max_ticks { EndpointTransportMode::Http } else { EndpointTransportMode::Auto }) {
        EndpointTransportMode::Http => false,
        EndpointTransportMode::Wss => true,
        EndpointTransportMode::Auto => check_compatibility(server_url, None, Duration::from_secs(5))
            .is_ok_and(|r| r.reachable && r.body["capabilities"].as_array().is_some_and(|c| c.iter().any(|v| v.as_str() == Some("terminal.outbound_wss.v1")))),
    }
}
fn wait_for_poll_or_wake(wake: &Arc<(Mutex<bool>, Condvar)>, duration: Duration) {
    let Ok(mut guard) = wake.0.lock() else { thread::sleep(duration); return; };
    if *guard { *guard = false; return; }
    if let Ok((mut g, _)) = wake.1.wait_timeout_while(guard, duration, |woken| !*woken) { *g = false; }
}
struct EndpointWakeHandler {
    wake: Arc<(Mutex<bool>, Condvar)>, cancelled: Arc<Mutex<HashMap<String, Instant>>>,
    server_supports_schema: bool, reported_mismatch: bool, pending_disconnect_error: Option<String>,
}
impl WssHandler for EndpointWakeHandler {
    fn on_connected(&mut self) { self.server_supports_schema = false; self.reported_mismatch = false; }
    fn on_disconnect(&mut self, reason: &str) {
        if !reason.trim().is_empty() { self.pending_disconnect_error = Some(reason.to_string()); }
    }
    fn build_heartbeat(&mut self, _: u64, _: Option<u64>) -> Option<String> {
        let clis = detect_local_clis().into_iter().filter(|c| c.available).map(|c| json!(c.id)).collect();
        let frame = EndpointWsHeartbeatFrame::new(clis, 0);
        let frame = if self.server_supports_schema { frame.with_schema(SchemaInfo::current()) } else { frame };
        serde_json::to_string(&frame).ok()
    }
    fn on_frame(&mut self, frame: ServerWsFrame) -> Option<String> {
        if let ServerWsFrame::EndpointTaskCancel { task_id, .. } = &frame {
            if let Ok(mut map) = self.cancelled.lock() { map.retain(|_, t| t.elapsed() < CANCEL_TTL); if map.len() >= CANCEL_CAP { if let Some(old) = map.iter().min_by_key(|(_, t)| *t).map(|(k, _)| k.clone()) { map.remove(&old); } } map.insert(task_id.clone(), Instant::now()); }
        }
        if matches!(frame, ServerWsFrame::EndpointTasksAvailable { .. } | ServerWsFrame::EndpointTaskCancel { .. }) {
            if let Ok(mut woken) = self.wake.0.lock() { *woken = true; self.wake.1.notify_all(); }
        }
        if let ServerWsFrame::HeartbeatAck { schema, schema_mismatch, .. } = &frame {
            if schema.is_some() { self.server_supports_schema = true; }
            if self.server_supports_schema {
                if *schema_mismatch && !self.reported_mismatch {
                    self.reported_mismatch = true;
                    return serde_json::to_string(&EndpointLinkErrorReportFrame::new_sanitized(
                        "schema_mismatch", "protocol", "endpoint schema drift detected")).ok();
                }
                if let Some(reason) = self.pending_disconnect_error.take() {
                    return serde_json::to_string(&EndpointLinkErrorReportFrame::new_sanitized("wss_reconnect", "transport", &reason)).ok();
                }
            }
        }
        None
    }
}
type WakePair = (Arc<(Mutex<bool>, Condvar)>, ShutdownSignal, Option<thread::JoinHandle<()>>);
fn start_endpoint_wss_wake(
    enabled: bool, server_url: String, device_id: String, company_id: String, token: String, heartbeat_ms: u64, cancelled: Arc<Mutex<HashMap<String, Instant>>>,
) -> WakePair {
    let wake = Arc::new((Mutex::new(false), Condvar::new()));
    let shutdown = ShutdownSignal::new();
    if !enabled { return (wake, shutdown, None); }
    let Ok(ws_path) = endpoint_ws_path(&device_id) else { return (wake, shutdown, None); };
    let (wake_clone, shut_clone) = (wake.clone(), shutdown.clone());
    let handle = thread::spawn(move || {
        let cfg = WssClientConfig {
            server_url, ws_path, bearer_token: token, company_id: Some(company_id),
            connect_timeout: Duration::from_secs(10), heartbeat_interval: Duration::from_millis(heartbeat_ms.max(1000)),
            backoff: BackoffConfig::default(), tls: TlsConfig::from_env(), max_sessions: None,
        };
        let _ = run_wss_loop(&cfg, &shut_clone, &mut EndpointWakeHandler {
            wake: wake_clone, cancelled, server_supports_schema: false, reported_mismatch: false, pending_disconnect_error: None,
        });
    });
    (wake, shutdown, Some(handle))
}
