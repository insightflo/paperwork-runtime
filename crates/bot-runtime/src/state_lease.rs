use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug)]
pub struct StateDirLease {
    lease_path: PathBuf,
    pid: u32,
}

impl StateDirLease {
    pub fn path(&self) -> &Path {
        &self.lease_path
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }
}

impl Drop for StateDirLease {
    fn drop(&mut self) {
        let Ok(record) = read_lease_record(&self.lease_path) else {
            return;
        };
        if record.pid == self.pid {
            let _ = fs::remove_file(&self.lease_path);
        }
    }
}

#[derive(Debug)]
pub enum LeaseError {
    AlreadyHeld {
        pid: u32,
        hostname: String,
        bot_id: String,
    },
    Io(String),
}

impl fmt::Display for LeaseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AlreadyHeld {
                pid,
                hostname,
                bot_id,
            } => {
                write!(f, "lease held by {bot_id} pid {pid} on {hostname}")
            }
            Self::Io(message) => write!(f, "lease io error: {message}"),
        }
    }
}

impl std::error::Error for LeaseError {}

#[derive(Debug, Serialize, Deserialize)]
struct LeaseRecord {
    pid: u32,
    started_at_unix_ms: u64,
    hostname: String,
    bot_id: String,
}

pub fn acquire_state_dir_lease(
    state_dir: &Path,
    bot_id: &str,
) -> Result<StateDirLease, LeaseError> {
    fs::create_dir_all(state_dir)
        .map_err(|e| LeaseError::Io(format!("failed to create state directory: {e}")))?;
    let lease_path = state_dir.join("daemon.lease.json");
    let hostname = current_hostname();

    if lease_path.exists() {
        match read_lease_record_with_grace(&lease_path) {
            Ok(record) if lease_is_live(&record, &hostname) => {
                return Err(LeaseError::AlreadyHeld {
                    pid: record.pid,
                    hostname: record.hostname,
                    bot_id: record.bot_id,
                });
            }
            Ok(_) | Err(_) => remove_stale_lease(&lease_path)?,
        }
    }

    write_new_lease(&lease_path, bot_id, &hostname)
}

fn write_new_lease(
    lease_path: &Path,
    bot_id: &str,
    hostname: &str,
) -> Result<StateDirLease, LeaseError> {
    let pid = std::process::id();
    let record = LeaseRecord {
        pid,
        started_at_unix_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0),
        hostname: hostname.to_string(),
        bot_id: bot_id.to_string(),
    };
    let bytes = serde_json::to_vec(&record)
        .map_err(|e| LeaseError::Io(format!("failed to serialize lease record: {e}")))?;

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    let mut file = match options.open(lease_path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            return Err(match read_lease_record_with_grace(lease_path) {
                Ok(record) => LeaseError::AlreadyHeld {
                    pid: record.pid,
                    hostname: record.hostname,
                    bot_id: record.bot_id,
                },
                Err(_) => LeaseError::Io(
                    "lease file appeared concurrently without a readable record".into(),
                ),
            });
        }
        Err(error) => {
            return Err(LeaseError::Io(format!(
                "failed to create lease file: {error}"
            )))
        }
    };
    file.write_all(&bytes)
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_all())
        .map_err(|e| LeaseError::Io(format!("failed to write lease file: {e}")))?;
    Ok(StateDirLease {
        lease_path: lease_path.to_path_buf(),
        pid,
    })
}

fn remove_stale_lease(lease_path: &Path) -> Result<(), LeaseError> {
    match fs::remove_file(lease_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(LeaseError::Io(format!(
            "failed to remove stale lease: {error}"
        ))),
    }
}

fn lease_is_live(record: &LeaseRecord, hostname: &str) -> bool {
    record.hostname == hostname && pid_alive(record.pid)
}

fn read_lease_record_with_grace(path: &Path) -> Result<LeaseRecord, String> {
    for attempt in 0..5 {
        match read_lease_record(path) {
            Ok(record) => return Ok(record),
            Err(error) if attempt == 4 => return Err(error),
            Err(_) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
    unreachable!()
}

fn read_lease_record(path: &Path) -> Result<LeaseRecord, String> {
    let bytes = fs::read(path).map_err(|e| format!("failed to read lease file: {e}"))?;
    if bytes.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Err("lease file is empty".into());
    }
    let record: LeaseRecord =
        serde_json::from_slice(&bytes).map_err(|e| format!("failed to parse lease file: {e}"))?;
    if record.pid == 0 || record.hostname.is_empty() {
        return Err("lease record is incomplete".into());
    }
    Ok(record)
}

fn current_hostname() -> String {
    Command::new("hostname")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|hostname| hostname.trim().to_string())
        .filter(|hostname| !hostname.is_empty())
        .unwrap_or_else(|| "unknown".into())
}

#[cfg(unix)]
fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let Ok(output) = Command::new("kill").args(["-0", &pid.to_string()]).output() else {
        return false;
    };
    if output.status.success() {
        return true;
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    stderr.contains("operation not permitted") || stderr.contains("permission denied")
}

#[cfg(not(unix))]
fn pid_alive(pid: u32) -> bool {
    pid != 0
}
