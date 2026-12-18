mod deep_link;
mod keep_awake;
mod workspace_state;

#[cfg(feature = "tauri-app")]
mod tray_controller;

use deep_link::PairingSessionGate;
use paperwork_bot_runtime::endpoint_doctor::{run_endpoint_doctor, CheckStatus, DoctorInput, DoctorReport};
use paperwork_bot_runtime::endpoint_setup::{default_config_path, default_cred_path, execute_pair};
use paperwork_bot_runtime::service_install::write_endpoint_config;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DoctorTraySummary {
    pub overall_ok: bool,
    pub headline: String,
    pub checks_count: usize,
    pub failed_checks: Vec<String>,
    pub raw_json: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayStatus { Active, Paused }

impl TrayStatus {
    pub fn as_str(self) -> &'static str { match self { Self::Active => "Active", Self::Paused => "Paused" } }
}

pub struct DesktopController { gate: PairingSessionGate, status: TrayStatus }

impl DesktopController {
    pub fn new() -> Self {
        Self { gate: PairingSessionGate::new(), status: TrayStatus::Active }
    }

    pub fn status(&self) -> TrayStatus { self.status }

    pub fn connected_state() -> workspace_state::ConnectedWorkspaceState {
        workspace_state::read_connected_workspace_state()
    }

    pub fn toggle_pause(&mut self) -> TrayStatus {
        self.status = match self.status { TrayStatus::Active => TrayStatus::Paused, TrayStatus::Paused => TrayStatus::Active };
        self.status
    }

    pub fn stage_deep_link(&mut self, raw_url: &str, now_ms: u64) -> Result<deep_link::PendingPairConfirmation, String> { self.gate.stage_deep_link(raw_url, now_ms) }

    pub fn cancel_confirmation(&mut self, confirmation_id: &str) -> bool { self.gate.cancel(confirmation_id) }

    pub fn confirm_and_pair(
        &mut self, confirmation_id: &str, raw_folders: Vec<String>, config_path: &Path, cred_path: &Path, token_path: &Path, now_ms: u64,
    ) -> Result<Value, String> {
        let confirmed = self.gate.confirm(confirmation_id, raw_folders, now_ms)?;
        let endpoint_name = confirmed.name.unwrap_or_else(|| "paperwork-desktop".to_string());
        write_endpoint_config(config_path, &confirmed.server, &endpoint_name, &confirmed.folders)?;
        execute_pair(&confirmed.server, confirmed.code, cred_path, token_path, confirmed.folders)
    }

    pub fn doctor_report_json(config_path: &Path, cred_path: &Path) -> Result<String, String> {
        let raw = fs::read_to_string(config_path).map_err(|error| format!("cannot read endpoint config {}: {error}", config_path.display()))?;
        let config: Value = serde_json::from_str(&raw).map_err(|error| format!("endpoint config is not valid JSON: {error}"))?;
        let server_url = config.get("server_url").and_then(Value::as_str).unwrap_or_default().to_string();
        let allowed_folders = match config.get("allowed_folders").and_then(Value::as_array) {
            Some(entries) => entries.iter().map(|entry| entry.as_str().map(split_folder_grant).ok_or_else(|| GRANT_ERROR.to_string())).collect::<Result<Vec<_>, String>>()?,
            None => Vec::new(),
        };
        let outbox_dir = config_path.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(Path::new(".")).join("outbox");
        let report = run_endpoint_doctor(&DoctorInput { server_url, config_path: config_path.to_path_buf(), allowed_folders, outbox_dir, detected_clis: Vec::new() });
        let raw_output = report.format_human();
        let structured_checks = workspace_state::parse_doctor_output(&raw_output);
        let mut value = serde_json::to_value(report).map_err(|error| format!("cannot serialize doctor report: {error}"))?;
        let obj = value.as_object_mut().ok_or_else(|| "doctor report serialization was not an object".to_string())?;
        obj.insert("credential_file_present".to_string(), json!(cred_path.is_file()));
        obj.insert("raw_output".to_string(), json!(raw_output));
        obj.insert("structured_checks".to_string(), json!(structured_checks));
        serde_json::to_string_pretty(&value).map_err(|error| format!("cannot encode doctor report: {error}"))
    }

    pub fn doctor_summary(config_path: &Path, cred_path: &Path) -> Result<DoctorTraySummary, String> {
        let raw_json = Self::doctor_report_json(config_path, cred_path)?;
        let report: DoctorReport = serde_json::from_str(&raw_json).map_err(|error| format!("doctor report JSON is invalid: {error}"))?;
        let count = |status| report.checks.iter().filter(|check| check.status == status).count();
        let (pass_count, warn_count) = (count(CheckStatus::Pass), count(CheckStatus::Warn));
        let failed_checks = report.checks.iter()
            .filter(|check| check.status == CheckStatus::Fail)
            .map(|check| format!("{}: {}", check.label, check.detail))
            .collect::<Vec<_>>();
        let checks_count = report.checks.len();
        let overall_ok = report.ready && failed_checks.is_empty();
        let headline = if overall_ok {
            format!("Doctor ready: {pass_count} passed, {warn_count} warnings, 0 failures across {checks_count} checks")
        } else {
            format!("Doctor not ready: {} of {checks_count} checks failed ({pass_count} passed, {warn_count} warnings)", failed_checks.len())
        };
        Ok(DoctorTraySummary { overall_ok, headline, checks_count, failed_checks, raw_json })
    }
}

impl Default for DesktopController {
    fn default() -> Self { Self::new() }
}

const GRANT_ERROR: &str = "endpoint config folder grants must be strings";

fn split_folder_grant(grant: &str) -> (PathBuf, String) {
    match grant.rsplit_once(':').filter(|(_, mode)| matches!(*mode, "ro" | "rw")) {
        Some((path, mode)) => (PathBuf::from(path), mode.to_string()),
        None => (PathBuf::from(grant), "ro".to_string()),
    }
}

#[cfg(feature = "tauri-app")]
mod tauri_app {
    use super::keep_awake::KeepAwakeGuard;
    use super::tray_controller::{self, SharedController, SharedKeepAwake, TrayController};
    use super::DesktopController;
    use std::sync::{Arc, Mutex};
    use tauri::Emitter;
    use tauri_plugin_deep_link::DeepLinkExt;

    pub fn run() {
        let controller: SharedController = Arc::new(Mutex::new(DesktopController::new()));
        let keep_awake: SharedKeepAwake = Arc::new(KeepAwakeGuard::new().expect("keep-awake supervisor thread failed to start"));
        let tray = Arc::new(TrayController::new(controller.clone(), keep_awake));
        tauri::Builder::default()
            .plugin(tauri_plugin_deep_link::init())
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(Vec::<&str>::new())))
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(controller.clone())
            .manage(tray.clone())
            .invoke_handler(tauri::generate_handler![
                tray_controller::get_connected_state,
                tray_controller::pick_folder,
                tray_controller::toggle_pause,
                tray_controller::stage_pair_link,
                tray_controller::cancel_pair,
                tray_controller::confirm_pair,
                tray_controller::run_doctor,
                tray_controller::get_keep_awake,
                tray_controller::set_keep_awake,
            ])
            .setup(move |app| {
                tray.install(app.handle())?;
                let deep_link_controller = controller.clone();
                let deep_link_handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        if let Ok(mut guard) = deep_link_controller.lock() {
                            if let Ok(pending) = guard.stage_deep_link(url.as_str(), tray_controller::now_ms()) {
                                let _ = deep_link_handle.emit("pair-confirmation-requested", &pending);
                            }
                        }
                    }
                });
                Ok(())
            })
            .run(tauri::generate_context!())
            .expect("Paperwork Bot desktop failed to start");
    }
}

#[cfg(feature = "tauri-app")]
fn main() { tauri_app::run(); }

#[cfg(not(feature = "tauri-app"))]
fn smoke_cli() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let out = match args.first().map(String::as_str) {
        None => "paperwork-bot-desktop smoke entrypoint\n  --doctor-json [config] [cred]\n  --connected-json\n  --validate-link <url>".to_string(),
        Some("--doctor-json") => {
            let config_path = args.get(1).map(PathBuf::from).map(Ok).unwrap_or_else(default_config_path)?;
            let cred_path = args.get(2).map(PathBuf::from).map(Ok).unwrap_or_else(default_cred_path)?;
            DesktopController::doctor_report_json(&config_path, &cred_path)?
        }
        Some("--connected-json") => serde_json::to_string_pretty(&DesktopController::connected_state()).map_err(|e| e.to_string())?,
        Some("--validate-link") => {
            let raw = args.get(1).ok_or_else(|| "--validate-link requires a URL".to_string())?;
            serde_json::to_string_pretty(&deep_link::parse_pair_deep_link(raw)?).map_err(|error| error.to_string())?
        }
        Some(other) => return Err(format!("unknown smoke command {other:?}")),
    };
    println!("{out}");
    Ok(())
}

#[cfg(not(feature = "tauri-app"))]
fn main() {
    if let Err(error) = smoke_cli() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_nanos()).unwrap_or(0);
        let path = std::env::temp_dir().join(format!("paperwork-bot-desktop-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn tray_pause_resume_toggles() {
        let mut controller = DesktopController::new();
        assert_eq!(controller.status(), TrayStatus::Active);
        assert_eq!(controller.toggle_pause(), TrayStatus::Paused);
        assert_eq!(controller.toggle_pause(), TrayStatus::Active);
    }

    #[test]
    fn doctor_json_has_report_shape_and_never_echoes_secret_material() {
        let dir = unique_temp_dir("doctor");
        let (config_path, cred_path) = (dir.join("endpoint.json"), dir.join("credentials.json"));
        let grant = format!("{}:ro", std::env::temp_dir().to_string_lossy());
        write_endpoint_config(&config_path, "https://paperwork.example.com", "desktop-test", &[grant]).unwrap();
        fs::write(&cred_path, "{\"token\":\"raw_test_token_12345\"}").unwrap();
        let report = DesktopController::doctor_report_json(&config_path, &cred_path).unwrap();
        assert!(report.contains("\"ready\"") && report.contains("\"checks\"") && report.contains("\"structured_checks\""));
        assert!(report.contains("\"credential_file_present\": true") && !report.contains("raw_test_token_12345"));
    }

    #[test]
    fn doctor_summary_is_structured_for_valid_config() {
        let dir = unique_temp_dir("doctor-summary");
        let (config_path, cred_path) = (dir.join("endpoint.json"), dir.join("credentials.json"));
        let grant = format!("{}:ro", std::env::temp_dir().to_string_lossy());
        write_endpoint_config(&config_path, "https://paperwork.example.com", "desktop-test", &[grant]).unwrap();
        fs::write(&cred_path, "{\"token\":\"raw_test_token_12345\"}").unwrap();
        let summary = DesktopController::doctor_summary(&config_path, &cred_path).unwrap();
        assert!(summary.overall_ok && summary.failed_checks.is_empty());
        assert_eq!(summary.checks_count, 5);
        assert!(summary.headline.starts_with("Doctor ready:"));
        assert!(summary.raw_json.contains("\"structured_checks\"") && summary.raw_json.contains("\"credential_file_present\": true"));
        assert!(!summary.raw_json.contains("raw_test_token_12345"));
    }

    #[test]
    fn doctor_summary_fails_closed_for_missing_or_corrupt_config() {
        let dir = unique_temp_dir("doctor-summary-invalid");
        let (config_path, cred_path) = (dir.join("endpoint.json"), dir.join("credentials.json"));
        let missing = DesktopController::doctor_summary(&config_path, &cred_path).unwrap_err();
        assert!(missing.contains("cannot read endpoint config"), "unexpected missing-config error: {missing}");
        fs::write(&config_path, "{ not valid json").unwrap();
        let corrupt = DesktopController::doctor_summary(&config_path, &cred_path).unwrap_err();
        assert!(corrupt.contains("endpoint config is not valid JSON"), "unexpected corrupt-config error: {corrupt}");
    }

    #[test]
    fn pairing_is_impossible_without_a_staged_confirmation() {
        let dir = unique_temp_dir("gate");
        let mut controller = DesktopController::new();
        let error = controller
            .confirm_and_pair("missing-confirmation", vec!["/tmp:ro".into()], &dir.join("endpoint.json"), &dir.join("credentials.json"), &dir.join("device.token"), 10)
            .unwrap_err();
        assert!(error.contains("unknown or already consumed") && !dir.join("endpoint.json").exists());
    }
}
