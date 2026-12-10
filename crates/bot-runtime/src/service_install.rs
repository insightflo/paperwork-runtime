//! Deterministic config and OS service-unit generators for personal endpoint
//! installation. Pure logic plus owner-only file writes; standalone so tests can
//! include this file by path without wiring it into lib.rs.
use serde_json::json;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::process::Command;

/// Everything needed to install one personal endpoint bot.
pub struct EndpointInitConfig {
    pub server_url: String,
    pub endpoint_name: String,
    pub binary_path: PathBuf,
    pub config_path: PathBuf,
    pub allowed_folders: Vec<String>,
}

/// Validate a server URL for the endpoint config: `https://` is required,
/// except plain `http://` on loopback hosts (`127.0.0.1` / `localhost`) for
/// local development. Rejects empty strings, whitespace, and control chars.
pub fn validate_server_url(url: &str) -> Result<String, String> {
    if url.is_empty() { return Err("server url is empty".to_string()); }
    for ch in url.chars() {
        if ch.is_whitespace() || ch.is_control() {
            return Err(format!("server url contains whitespace or control character: {ch:?}"));
        }
    }
    if url.starts_with("https://") || is_local_http(url) { Ok(url.to_string()) } else {
        Err("server url must use https:// (or http://127.0.0.1 / http://localhost for local dev)".to_string())
    }
}

/// Plain http is only accepted when the host is exactly loopback:
/// the prefix must be followed by end-of-string, `:port`, or `/path`.
fn is_local_http(url: &str) -> bool {
    ["http://127.0.0.1", "http://localhost"].iter().any(|host| {
        url.strip_prefix(host).is_some_and(|rest| rest.is_empty() || rest.starts_with(':') || rest.starts_with('/'))
    })
}

/// Write the endpoint JSON config with owner-only permissions/ACL.
fn validate_endpoint_name(endpoint_name: &str) -> Result<(), String> {
    if endpoint_name.trim().is_empty() { return Err("endpoint name must not be empty".into()); }
    if endpoint_name.chars().any(|ch| ch.is_control()) { return Err("endpoint name must not contain control characters".into()); }
    Ok(())
}

pub fn write_endpoint_config(path: &Path, server_url: &str, endpoint_name: &str, allowed_folders: &[String]) -> Result<(), String> {
    let server_url = validate_server_url(server_url)?;
    validate_endpoint_name(endpoint_name)?;
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) { create_private_dir(parent)?; }
    let value = json!({ "server_url": server_url, "endpoint_name": endpoint_name, "allowed_folders": allowed_folders });
    let body = serde_json::to_string_pretty(&value).map_err(|e| format!("serialize endpoint config: {e}"))? + "\n";
    write_private_file(path, body.as_bytes()).map_err(|e| format!("write endpoint config {}: {e}", path.display()))
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(|e| format!("restrict {}: {e}", path.display()))?;
    }
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    result.map_err(|e| format!("write {}: {e}", path.display()))?;
    #[cfg(windows)]
    if let Err(error) = restrict_windows_acl(path, false) {
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(())
}

/// Create `dir` (and any missing ancestors) so that every newly created
/// directory is owner-only (`0700` on Unix). Existing directories keep their
/// current permissions.
#[cfg(unix)]
pub fn create_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut missing: Vec<&Path> = Vec::new();
    let mut cursor = dir;
    while !cursor.as_os_str().is_empty() && !cursor.exists() {
        missing.push(cursor);
        match cursor.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => cursor = parent,
            _ => break,
        }
    }
    for component in missing.iter().rev() {
        fs::create_dir(component).map_err(|e| format!("create dir {}: {e}", component.display()))?;
        fs::set_permissions(component, fs::Permissions::from_mode(0o700)).map_err(|e| format!("restrict dir {}: {e}", component.display()))?;
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn create_private_dir(dir: &Path) -> Result<(), String> {
    let mut missing: Vec<&Path> = Vec::new();
    let mut cursor = dir;
    while !cursor.as_os_str().is_empty() && !cursor.exists() {
        missing.push(cursor);
        match cursor.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => cursor = parent,
            _ => break,
        }
    }
    for component in missing.iter().rev() {
        fs::create_dir(component).map_err(|e| format!("create dir {}: {e}", component.display()))?;
        #[cfg(windows)]
        restrict_windows_acl(component, true)?;
    }
    Ok(())
}

/// Restrict a Windows file/directory to its owner using icacls. This is
/// fail-closed: any icacls failure is returned instead of leaving loose ACLs.
#[cfg(windows)]
pub fn restrict_windows_acl(path: &Path, is_dir: bool) -> Result<(), String> {
    let grant = if is_dir { "*S-1-3-4:(OI)(CI)F" } else { "*S-1-3-4:F" };
    let output = Command::new("icacls").arg(path).arg("/inheritance:r").arg("/grant:r").arg(grant).arg("/Q").output()
        .map_err(|e| format!("icacls could not start for {}: {e}", path.display()))?;
    if output.status.success() { Ok(()) } else { Err(format!("icacls failed for {} with {}", path.display(), output.status)) }
}

/// Escape a string for embedding inside XML text/attribute values.
fn xml_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"), '<' => out.push_str("&lt;"), '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"), '\'' => out.push_str("&apos;"), _ => out.push(ch),
        }
    }
    out
}

/// Render the macOS LaunchAgent plist that starts endpoint-run at login.
pub fn render_macos_launch_agent_plist(cfg: &EndpointInitConfig) -> String {
    let binary = xml_escape(&cfg.binary_path.to_string_lossy());
    let config = xml_escape(&cfg.config_path.to_string_lossy());
    let mut plist = String::new();
    plist.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    plist.push_str("<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" ");
    plist.push_str("\"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n");
    plist.push_str("<plist version=\"1.0\">\n<dict>\n");
    plist.push_str("  <key>Label</key>\n  <string>si.insightflo.paperwork-bot</string>\n");
    plist.push_str("  <key>ProgramArguments</key>\n  <array>\n");
    plist.push_str(&format!("    <string>{binary}</string>\n"));
    plist.push_str("    <string>endpoint-run</string>\n");
    plist.push_str("    <string>--config</string>\n");
    plist.push_str(&format!("    <string>{config}</string>\n"));
    plist.push_str("  </array>\n");
    plist.push_str("  <key>RunAtLoad</key>\n  <true/>\n");
    plist.push_str("  <key>KeepAlive</key>\n  <true/>\n");
    plist.push_str("</dict>\n</plist>\n");
    plist
}

/// Render the `systemd --user` unit that restarts endpoint-run on failure.
pub fn render_linux_systemd_user_unit(cfg: &EndpointInitConfig) -> String {
    let binary = cfg.binary_path.to_string_lossy();
    let config = cfg.config_path.to_string_lossy();
    let name = &cfg.endpoint_name;
    format!(
        "[Unit]\nDescription=Paperwork personal endpoint bot ({name})\nAfter=network-online.target\n\n\
         [Service]\nExecStart=\"{binary}\" endpoint-run --config \"{config}\"\nRestart=on-failure\nRestartSec=5\n\n\
         [Install]\nWantedBy=default.target\n"
    )
}

/// Escape `'` for embedding inside a single-quoted PowerShell string.
fn powershell_quote(value: &str) -> String { value.replace('\'', "''") }

/// Render the PowerShell script that registers a Windows scheduled task
/// starting endpoint-run at user logon. Paths with spaces remain quoted.
pub fn render_windows_task_script(cfg: &EndpointInitConfig) -> String {
    let binary = powershell_quote(&cfg.binary_path.to_string_lossy());
    let config = powershell_quote(&cfg.config_path.to_string_lossy());
    let name = powershell_quote(&cfg.endpoint_name);
    format!(
        "$ErrorActionPreference = 'Stop'\n\
         $action = New-ScheduledTaskAction -Execute '{binary}' -Argument 'endpoint-run --config \"{config}\"'\n\
         $trigger = New-ScheduledTaskTrigger -AtLogOn\n\
         $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries\n\
         Register-ScheduledTask -TaskName 'PaperworkBot' -Action $action -Trigger $trigger -Settings $settings -Force \
         -Description 'Paperwork personal endpoint bot ({name})' | Out-Null\n"
    )
}

fn validate_service_input(os: &str, cfg: &EndpointInitConfig) -> Result<(), String> {
    if !matches!(os, "macos" | "linux" | "windows") { return Err(format!("invalid --os {os:?}; expected macos|linux|windows")); }
    validate_server_url(&cfg.server_url)?;
    validate_endpoint_name(&cfg.endpoint_name)?;
    for path in [&cfg.binary_path, &cfg.config_path] {
        if path.to_string_lossy().chars().any(|c| c == '"' || c.is_control()) {
            return Err("service binary/config paths must not contain double quotes or control characters".into());
        }
    }
    Ok(())
}

fn service_file_name(os: &str) -> &'static str {
    match os {
        "macos" => "si.insightflo.paperwork-bot.plist",
        "linux" => "paperwork-bot.service",
        _ => "install-paperwork-bot-task.ps1",
    }
}
fn default_service_dir(os: &str) -> Result<PathBuf, String> {
    let home_key = if os == "windows" { "LOCALAPPDATA" } else { "HOME" };
    let home = std::env::var_os(home_key).or_else(|| std::env::var_os("USERPROFILE"))
        .ok_or_else(|| "cannot determine home directory; pass --service-dir".to_string())?;
    let home = PathBuf::from(home);
    Ok(match os {
        "macos" => home.join("Library").join("LaunchAgents"),
        "linux" => home.join(".config").join("systemd").join("user"),
        _ => home.join("Paperwork"),
    })
}

/// Render and install one owner-only OS service file, creating the target
/// directory when needed. Loading/registering it with the OS is separate.
pub fn install_service_file(os: &str, cfg: &EndpointInitConfig, service_dir: Option<&Path>) -> Result<(PathBuf, String), String> {
    validate_service_input(os, cfg)?;
    let dir = service_dir.map(PathBuf::from).map(Ok).unwrap_or_else(|| default_service_dir(os))?;
    create_private_dir(&dir)?;
    let rendered = match os {
        "macos" => render_macos_launch_agent_plist(cfg),
        "linux" => render_linux_systemd_user_unit(cfg),
        _ => render_windows_task_script(cfg),
    };
    let body = if os == "windows" { format!("\u{feff}{rendered}") } else { rendered };
    let path = dir.join(service_file_name(os));
    write_private_file(&path, body.as_bytes())?;
    Ok((path, body))
}
