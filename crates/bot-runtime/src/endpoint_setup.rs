//! One-stop personal endpoint setup, pairing, and service installation.
use paperwork_bot_runtime::endpoint_doctor::{run_endpoint_doctor, DoctorInput};
use paperwork_bot_runtime::endpoint_http::HttpTransportConfig;
use paperwork_bot_runtime::endpoint_pairing::{complete_pairing, load_or_create_dpop_key, normalize_pairing_code, DeviceCredential};
use paperwork_bot_runtime::endpoint_protocol::{build_auth_headers, DetectedCli as WireDetectedCli, EndpointUrls, PairRequest, PairResponse};
use paperwork_bot_runtime::endpoint_runner::endpoint_file_path;
use paperwork_bot_runtime::local_tools::detect_local_clis;
use paperwork_bot_runtime::service_install::{install_service_file, validate_server_url, write_endpoint_config, EndpointInitConfig};
use paperwork_bot_runtime::token::sha256_hex;
use serde_json::{json, Value};
use std::{env, path::{Path, PathBuf}, process::Command};
const DEFAULT_CREDENTIAL_TTL_MS: u64 = 90 * 24 * 60 * 60 * 1000;
fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")).filter(|v| !v.is_empty()).map(PathBuf::from)
}
fn home_text() -> Option<String> { home_dir().map(|p| p.to_string_lossy().into_owned()).filter(|v| !v.is_empty()) }
pub fn default_config_path() -> Result<PathBuf, String> {
    home_dir().map(|h| h.join(".paperwork").join("endpoint.json")).ok_or_else(|| "cannot determine home directory; pass --config <path>".into())
}
pub fn default_cred_path() -> Result<PathBuf, String> {
    home_dir().map(|h| h.join(".paperwork").join("credentials.json")).ok_or_else(|| "cannot determine home directory; pass --cred <path>".into())
}
pub fn default_name() -> String {
    env::var("HOSTNAME").or_else(|_| env::var("COMPUTERNAME")).unwrap_or_else(|_| "my-device".into())
        .split('.').next().filter(|s| !s.trim().is_empty()).unwrap_or("my-device").to_string()
}
fn find_flag(args: &[String], name: &str) -> Option<String> { args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone()) }
fn require_flag(args: &[String], name: &str) -> Result<String, String> { find_flag(args, name).ok_or_else(|| format!("missing required flag {name}")) }
fn collect_flags(args: &[String], name: &str) -> Vec<String> { args.windows(2).filter(|w| w[0] == name).map(|w| w[1].clone()).collect() }
/// Validate and expand one `path[:ro|rw]` grant before any storage or use.
pub fn parse_and_expand_folder_grant(raw: &str) -> Result<String, String> {
    parse_and_expand_folder_grant_with_home(raw, home_text().as_deref())
}
/// Pure implementation of folder-grant parsing, home expansion, and rejection.
pub fn parse_and_expand_folder_grant_with_home(raw: &str, home: Option<&str>) -> Result<String, String> {
    let (path, mode) = split_folder_mode(raw)?;
    let expanded = expand_home_prefix(path, home)?;
    validate_expanded_folder(&expanded)?;
    Ok(mode.map_or(expanded.clone(), |m| format!("{expanded}:{m}")))
}
fn split_folder_mode(raw: &str) -> Result<(&str, Option<&str>), String> {
    if raw.len() >= 3 && (raw.ends_with(":ro") || raw.ends_with(":rw")) {
        let (path, mode) = raw.rsplit_once(':').expect("suffix contains colon");
        if path.is_empty() { return Err("folder path must not be empty".into()); }
        return Ok((path, Some(mode)));
    }
    if let Some((before, suffix)) = raw.rsplit_once(':') {
        let windows_drive = before.len() == 1 && before.as_bytes().first().is_some_and(u8::is_ascii_alphabetic);
        let suffix_is_path = suffix.contains('/') || suffix.contains('\\') || (suffix.is_empty() && windows_drive);
        if !windows_drive && !suffix_is_path { return Err(format!("invalid folder grant {raw:?}; only trailing :ro or :rw is supported")); }
    }
    if raw.is_empty() { return Err("folder path must not be empty".into()); }
    Ok((raw, None))
}
fn join_home(home: &str, rest: &str, separator: char) -> String {
    let mut root = home.trim_end_matches(['/', '\\']).to_string();
    if root.is_empty() { root.push(if separator == '\\' { '\\' } else { '/' }); }
    format!("{root}{separator}{rest}")
}
fn expand_home_prefix(path: &str, home: Option<&str>) -> Result<String, String> {
    let lower = path.to_ascii_lowercase();
    let (rest, separator) = if path == "~" || lower == "%userprofile%" {
        return home.map(str::to_string).filter(|h| !h.is_empty()).ok_or_else(|| "cannot expand folder home prefix without HOME/USERPROFILE".into());
    } else if let Some(rest) = path.strip_prefix("~/") { (rest, '/') }
    else if let Some(rest) = path.strip_prefix("~\\") { (rest, '\\') }
    else if lower.starts_with("%userprofile%\\") { (&path["%userprofile%\\".len()..], '\\') }
    else if lower.starts_with("%userprofile%/") { (&path["%userprofile%/".len()..], '/') }
    else { return Ok(path.to_string()) };
    if rest.is_empty() { return Err("folder path must not be empty".into()); }
    let home = home.filter(|h| !h.is_empty()).ok_or("cannot expand folder home prefix without HOME/USERPROFILE")?;
    Ok(join_home(home, rest, separator))
}
fn validate_expanded_folder(path: &str) -> Result<(), String> {
    if path.is_empty() { return Err("folder path must not be empty".into()); }
    if path.chars().any(|c| c.is_ascii_control() || c == '"') { return Err("folder path contains a control character or double quote".into()); }
    if path.split(['/', '\\']).any(|segment| segment == "..") { return Err("folder path must not contain .. traversal segments".into()); }
    Ok(())
}
pub fn is_valid_sha256_hex(value: &str) -> bool { value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()) }
/// Publish secret-bearing bytes only after private temp-file creation and fsync.
pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    paperwork_bot_runtime::service_install::create_private_dir(parent)?;
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| "system clock unavailable")?.as_nanos();
    let temporary = parent.join(format!(".endpoint-{}-{nonce}.tmp", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temporary).map_err(|_| "cannot create private credential file")?;
    #[cfg(windows)]
    if let Err(error) = paperwork_bot_runtime::service_install::restrict_windows_acl(&temporary, false) { drop(file); let _ = std::fs::remove_file(&temporary); return Err(error); }
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| std::fs::rename(&temporary, path));
    if result.is_err() { let _ = std::fs::remove_file(&temporary); }
    result.map_err(|_| "cannot publish private credential file")?;
    #[cfg(windows)]
    if let Err(error) = paperwork_bot_runtime::service_install::restrict_windows_acl(path, false) { let _ = std::fs::remove_file(path); return Err(error); }
    Ok(())
}
pub fn execute_pair(server: &str, code: String, cred_path: &Path, token_path: &Path, allowed_folders: Vec<String>) -> Result<Value, String> {
    let server = validate_server_url(server)?;
    if endpoint_file_path(token_path)? == endpoint_file_path(cred_path)? { return Err("token and credential paths must differ".into()); }
    let pair_url = EndpointUrls::new(&server)?.pair_url();
    let detected_clis = detect_local_clis().into_iter().map(|cli| WireDetectedCli::Details {
        id: cli.id.to_string(), binary: cli.binary.to_string(), path: cli.path.map(|p| p.to_string_lossy().into_owned()), available: cli.available,
    }).collect();
    let request = PairRequest { code, os: env::consts::OS.into(), arch: env::consts::ARCH.into(), detected_clis };
    let transport = HttpTransportConfig { server_url: server, timeout_secs: 15, company_id: None, device_token: None };
    // Enroll `dpopJkt` + send the DPoP proof; an unwritable key path falls back to the legacy request.
    let dpop = load_or_create_dpop_key(cred_path).ok();
    let response = complete_pairing(&transport, &pair_url, &request, dpop.as_ref())?;
    if !(200..300).contains(&response.status) { return Err(format!("pairing HTTP {}", response.status)); }
    let pair: PairResponse = serde_json::from_str(&response.body).map_err(|_| "invalid pairing response")?;
    build_auth_headers(&pair.device_token, &pair.company_id)?;
    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let token_hash = sha256_hex(&pair.device_token);
    if !is_valid_sha256_hex(&token_hash) { return Err("internal credential hash invalid".into()); }
    let credential = DeviceCredential { device_id: pair.device_id.clone(), bot_name: pair.bot_name.clone(), server_url: transport.server_url.clone(),
        token_hash, issued_at_ms: now_ms, expires_at_ms: now_ms + DEFAULT_CREDENTIAL_TTL_MS, allowed_folders, pairing_id: None };
    let mut stored = serde_json::to_value(&credential).map_err(|_| "cannot serialize credential")?; stored["companyId"] = json!(pair.company_id);
    let mut serialized = stored.to_string(); let paired = paperwork_bot_runtime::owner_guard::commit_new_pairing(cred_path, token_path, serialized.as_bytes(), pair.device_token.as_bytes()); paperwork_bot_runtime::secret_wipe::wipe_string(&mut serialized); paired?;
    let scrub = |value: String| value.replace(&pair.device_token, "[REDACTED]");
    Ok(json!({ "ok": true, "deviceId": scrub(pair.device_id), "botName": scrub(pair.bot_name), "companyId": scrub(pair.company_id),
        "tokenPreview": scrub(pair.token_preview), "credPath": scrub(cred_path.to_string_lossy().into_owned()) }))
}
fn validate_pair_flags(args: &[String]) -> Result<(), String> {
    let value_flags = ["--server", "--code", "--cred", "--token-file", "--folder"];
    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        if !value_flags.contains(&flag) { return Err(format!("unknown endpoint-pair flag {flag:?}")); }
        if args.get(i + 1).is_none_or(|v| v.is_empty() || v.starts_with("--")) { return Err(format!("{flag} requires a value")); }
        i += 2;
    }
    Ok(())
}
pub fn cmd_endpoint_pair(args: &[String]) -> Result<Value, String> {
    validate_pair_flags(args)?;
    let server = require_flag(args, "--server")?;
    let code = normalize_pairing_code(&require_flag(args, "--code")?)?;
    let cred_path = find_flag(args, "--cred").map(PathBuf::from).map(Ok).unwrap_or_else(default_cred_path)?;
    let token_path = find_flag(args, "--token-file").map(PathBuf::from).unwrap_or_else(|| cred_path.with_file_name("device.token"));
    let folders = collect_flags(args, "--folder").into_iter().map(|raw| parse_and_expand_folder_grant(&raw)).collect::<Result<Vec<_>, _>>()?;
    execute_pair(&server, code, &cred_path, &token_path, folders)
}
#[derive(Default)]
struct SetupOptions { server: Option<String>, code: Option<String>, name: Option<String>, folders: Vec<String>, config: Option<PathBuf>, cred: Option<PathBuf>, token_file: Option<PathBuf>, os: Option<String>, service_dir: Option<PathBuf>, no_service: bool, no_load: bool }
fn take_value(args: &[String], index: &mut usize, flag: &str) -> Result<String, String> {
    *index += 1;
    args.get(*index).filter(|v| !v.is_empty() && !v.starts_with("--")).cloned().ok_or_else(|| format!("{flag} requires a value"))
}
fn parse_setup_args(args: &[String]) -> Result<SetupOptions, String> {
    let mut out = SetupOptions::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--server" => out.server = Some(take_value(args, &mut i, "--server")?), "--code" => out.code = Some(take_value(args, &mut i, "--code")?),
            "--name" => out.name = Some(take_value(args, &mut i, "--name")?), "--folder" => out.folders.push(take_value(args, &mut i, "--folder")?),
            "--config" => out.config = Some(PathBuf::from(take_value(args, &mut i, "--config")?)), "--cred" => out.cred = Some(PathBuf::from(take_value(args, &mut i, "--cred")?)),
            "--token-file" => out.token_file = Some(PathBuf::from(take_value(args, &mut i, "--token-file")?)), "--os" => out.os = Some(take_value(args, &mut i, "--os")?),
            "--service-dir" => out.service_dir = Some(PathBuf::from(take_value(args, &mut i, "--service-dir")?)),
            "--no-service" => out.no_service = true, "--no-load" => out.no_load = true,
            other => return Err(format!("unknown setup flag {other:?}")),
        }
        i += 1;
    }
    if out.server.is_none() { return Err("missing required flag --server".into()); }
    if out.code.is_none() { return Err("missing required flag --code".into()); }
    if let Some(os) = out.os.as_deref().filter(|os| !matches!(*os, "macos" | "linux" | "windows")) { return Err(format!("invalid --os {os:?}; expected macos|linux|windows")); }
    Ok(out)
}
fn split_grant_mode(grant: &str) -> (PathBuf, String) {
    if let Some((path, mode)) = grant.rsplit_once(':').filter(|(_, mode)| matches!(*mode, "ro" | "rw")) { (PathBuf::from(path), mode.to_string()) }
    else { (PathBuf::from(grant), "ro".to_string()) }
}
fn run_loader(command: &mut Command, label: &str) -> Result<(), String> {
    let output = command.output().map_err(|e| format!("{label} could not start: {e}"))?;
    if output.status.success() { Ok(()) } else { Err(format!("{label} exited with {}", output.status)) }
}
pub fn load_service(os: &str, service_path: &Path) -> Result<(), String> {
    match os {
        "macos" => {
            let uid = Command::new("id").arg("-u").output().map_err(|e| format!("id -u could not start: {e}"))?;
            let uid = String::from_utf8_lossy(&uid.stdout).trim().to_string();
            if !uid.bytes().all(|b| b.is_ascii_digit()) { return Err("id -u returned an invalid uid".into()); }
            let bootout_target = format!("gui/{uid}/si.insightflo.paperwork-bot");
            let _ = Command::new("launchctl").args(["bootout", bootout_target.as_str()]).output();
            run_loader(Command::new("launchctl").arg("bootstrap").arg(format!("gui/{uid}")).arg(service_path), "launchctl bootstrap")
        }
        "linux" => {
            run_loader(Command::new("systemctl").args(["--user", "daemon-reload"]), "systemctl daemon-reload")?;
            run_loader(Command::new("systemctl").args(["--user", "enable", "--now", "paperwork-bot.service"]), "systemctl enable")?;
            run_loader(Command::new("systemctl").args(["--user", "restart", "paperwork-bot.service"]), "systemctl restart")
        }
        "windows" => run_loader(Command::new("powershell").args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]).arg(service_path), "scheduled task registration"),
        _ => Err(format!("invalid --os {os:?}; expected macos|linux|windows")),
    }
}
fn service_load_state(os: &str, service_path: &Path, skipped: bool) -> (bool, Option<String>) {
    if skipped { return (false, Some("service load skipped by --no-load or --service-dir".into())); }
    match load_service(os, service_path) { Ok(()) => (true, None), Err(error) => (false, Some(error)) }
}
pub fn cmd_setup(args: &[String]) -> Result<Value, String> {
    let opts = parse_setup_args(args)?;
    let server = validate_server_url(&opts.server.expect("required server"))?;
    let code = normalize_pairing_code(&opts.code.expect("required code"))?;
    let name = opts.name.unwrap_or_else(default_name);
    if name.trim().is_empty() || name.chars().any(char::is_control) { return Err("endpoint name must be non-empty and contain no control characters".into()); }
    let raw_folders = if opts.folders.is_empty() { vec!["~/Projects:ro".to_string()] } else { opts.folders };
    let folders = raw_folders.iter().map(|raw| parse_and_expand_folder_grant(raw)).collect::<Result<Vec<_>, _>>()?;
    let config_path = opts.config.map(Ok).unwrap_or_else(default_config_path)?;
    let cred_path = opts.cred.map(Ok).unwrap_or_else(default_cred_path)?;
    let token_path = opts.token_file.unwrap_or_else(|| cred_path.with_file_name("device.token"));
    write_endpoint_config(&config_path, &server, &name, &folders)?;
    let pair = execute_pair(&server, code, &cred_path, &token_path, folders.clone())?;
    let detected_clis = detect_local_clis().into_iter().filter(|cli| cli.available).map(|cli| cli.id.to_string()).collect();
    let doctor = run_endpoint_doctor(&DoctorInput { server_url: server.clone(), config_path: config_path.clone(),
        allowed_folders: folders.iter().map(|grant| split_grant_mode(grant)).collect(), outbox_dir: config_path.parent().unwrap_or(Path::new(".")).join("outbox"), detected_clis });
    let os = opts.os.unwrap_or_else(|| env::consts::OS.to_string());
    let mut service_path = None;
    let (mut service_loaded, mut service_warning) = (false, None);
    if !opts.no_service {
        let cfg = EndpointInitConfig { server_url: server.clone(), endpoint_name: name.clone(), binary_path: env::current_exe().map_err(|e| format!("cannot determine binary path: {e}"))?,
            config_path: config_path.clone(), allowed_folders: folders.clone() };
        let (installed, _) = install_service_file(&os, &cfg, opts.service_dir.as_deref())?;
        let (loaded, warning) = service_load_state(&os, &installed, opts.no_load || opts.service_dir.is_some());
        service_path = Some(installed); service_loaded = loaded; service_warning = warning;
    }
    let mut summary = pair;
    summary["ok"] = json!(doctor.ready); summary["serverUrl"] = json!(server); summary["endpointName"] = json!(name);
    summary["configPath"] = json!(config_path.to_string_lossy()); summary["tokenPath"] = json!(token_path.to_string_lossy());
    summary["allowedFolders"] = json!(folders); summary["doctor"] = json!(doctor);
    summary["serviceInstalled"] = json!(service_path.is_some()); summary["serviceLoaded"] = json!(service_loaded);
    if let Some(path) = service_path { summary["servicePath"] = json!(path.to_string_lossy()); }
    if let Some(warning) = service_warning { summary["serviceLoadWarning"] = json!(warning); }
    Ok(summary)
}
pub fn cmd_install_service(args: &[String]) -> Result<Value, String> {
    let os = require_flag(args, "--os")?;
    if !matches!(os.as_str(), "macos" | "linux" | "windows") { return Err(format!("invalid --os {os:?}; expected macos|linux|windows")); }
    let server = validate_server_url(&require_flag(args, "--server")?)?;
    let name = require_flag(args, "--name")?;
    if name.trim().is_empty() || name.chars().any(char::is_control) { return Err("endpoint name must be non-empty and contain no control characters".into()); }
    let binary_path = find_flag(args, "--binary").map(PathBuf::from).map(Ok).unwrap_or_else(|| env::current_exe().map_err(|e| format!("cannot determine binary path; pass --binary: {e}")))?;
    let config_path = find_flag(args, "--config").map(PathBuf::from).map(Ok).unwrap_or_else(default_config_path)?;
    let service_dir = find_flag(args, "--service-dir").map(PathBuf::from);
    let no_load = args.iter().any(|a| a == "--no-load");
    let cfg = EndpointInitConfig { server_url: server, endpoint_name: name, binary_path, config_path, allowed_folders: Vec::new() };
    let (service_path, _) = install_service_file(&os, &cfg, service_dir.as_deref())?;
    let (service_loaded, service_warning) = service_load_state(&os, &service_path, no_load || service_dir.is_some());
    let mut summary = json!({ "ok": true, "servicePath": service_path.to_string_lossy(), "serviceLoaded": service_loaded });
    if let Some(warning) = service_warning { summary["serviceLoadWarning"] = json!(warning); }
    Ok(summary)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn expands_home_and_userprofile_case_insensitively() {
        let unix = Some("/home/me"); let win = Some("C:\\Users\\me");
        assert_eq!(parse_and_expand_folder_grant_with_home("~/Projects:ro", unix).unwrap(), "/home/me/Projects:ro");
        assert_eq!(parse_and_expand_folder_grant_with_home("~/Projects:rw", unix).unwrap(), "/home/me/Projects:rw");
        assert_eq!(parse_and_expand_folder_grant_with_home("~", unix).unwrap(), "/home/me");
        assert_eq!(parse_and_expand_folder_grant_with_home("~\\Projects", unix).unwrap(), "/home/me\\Projects");
        assert_eq!(parse_and_expand_folder_grant_with_home("%USERPROFILE%\\Projects:rw", win).unwrap(), "C:\\Users\\me\\Projects:rw");
        assert_eq!(parse_and_expand_folder_grant_with_home("%userprofile%", win).unwrap(), "C:\\Users\\me");
    }
    #[test]
    fn preserves_windows_drive_paths_and_strips_only_trailing_modes() {
        let home = Some("C:\\Users\\me");
        assert_eq!(parse_and_expand_folder_grant_with_home("C:\\Users\\me\\Projects", home).unwrap(), "C:\\Users\\me\\Projects");
        assert_eq!(parse_and_expand_folder_grant_with_home("C:\\Users\\me\\Projects:rw", home).unwrap(), "C:\\Users\\me\\Projects:rw");
        assert_eq!(parse_and_expand_folder_grant_with_home("C:\\Users\\First Last\\Projects:rw", home).unwrap(), "C:\\Users\\First Last\\Projects:rw");
        assert_eq!(parse_and_expand_folder_grant_with_home("/tmp/work", home).unwrap(), "/tmp/work");
        assert!(parse_and_expand_folder_grant_with_home("/tmp/work:write", home).is_err());
    }
    #[test]
    fn rejects_empty_traversal_control_and_quote_paths() {
        let home = Some("/home/me");
        for raw in ["", ":ro", "../x", "/tmp/../x", "/tmp/a\0b", "/tmp/a\"b", "~/../x"] { assert!(parse_and_expand_folder_grant_with_home(raw, home).is_err(), "{raw:?}"); }
    }
    #[test]
    fn validates_sha256_hex_shape() {
        assert!(is_valid_sha256_hex(&"a".repeat(64))); assert!(is_valid_sha256_hex(&"0123456789abcdef".repeat(4)));
        assert!(!is_valid_sha256_hex(&"g".repeat(64))); assert!(!is_valid_sha256_hex(&"a".repeat(63)));
    }
}
