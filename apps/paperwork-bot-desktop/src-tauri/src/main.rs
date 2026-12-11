mod deep_link;
mod workspace_state;

use deep_link::PairingSessionGate;
use paperwork_bot_runtime::endpoint_doctor::{run_endpoint_doctor, DoctorInput};
use paperwork_bot_runtime::endpoint_setup::{default_config_path, default_cred_path, execute_pair};
use paperwork_bot_runtime::service_install::write_endpoint_config;
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayStatus { Active, Paused }

impl TrayStatus {
    pub fn as_str(self) -> &'static str {
        match self { Self::Active => "Active", Self::Paused => "Paused" }
    }
}

pub struct DesktopController {
    gate: PairingSessionGate,
    status: TrayStatus,
}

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

    pub fn stage_deep_link(&mut self, raw_url: &str, now_ms: u64) -> Result<deep_link::PendingPairConfirmation, String> {
        self.gate.stage_deep_link(raw_url, now_ms)
    }

    pub fn cancel_confirmation(&mut self, confirmation_id: &str) -> bool {
        self.gate.cancel(confirmation_id)
    }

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
        let mut allowed_folders = Vec::new();
        if let Some(entries) = config.get("allowed_folders").and_then(Value::as_array) {
            for entry in entries {
                let grant = entry.as_str().ok_or_else(|| "endpoint config folder grants must be strings".to_string())?;
                allowed_folders.push(split_folder_grant(grant));
            }
        }
        let outbox_dir = config_path.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(Path::new(".")).join("outbox");
        let report = run_endpoint_doctor(&DoctorInput {
            server_url, config_path: config_path.to_path_buf(), allowed_folders, outbox_dir, detected_clis: Vec::new(),
        });
        let raw_output = report.format_human();
        let structured_checks = workspace_state::parse_doctor_output(&raw_output);
        let mut value = serde_json::to_value(report).map_err(|error| format!("cannot serialize doctor report: {error}"))?;
        let obj = value.as_object_mut().ok_or_else(|| "doctor report serialization was not an object".to_string())?;
        obj.insert("credential_file_present".to_string(), json!(cred_path.is_file()));
        obj.insert("raw_output".to_string(), json!(raw_output));
        obj.insert("structured_checks".to_string(), json!(structured_checks));
        serde_json::to_string_pretty(&value).map_err(|error| format!("cannot encode doctor report: {error}"))
    }
}

impl Default for DesktopController {
    fn default() -> Self { Self::new() }
}

fn split_folder_grant(grant: &str) -> (PathBuf, String) {
    if let Some((path, mode)) = grant.rsplit_once(':').filter(|(_, mode)| matches!(*mode, "ro" | "rw")) {
        (PathBuf::from(path), mode.to_string())
    } else {
        (PathBuf::from(grant), "ro".to_string())
    }
}

#[cfg(feature = "tauri-app")]
mod tauri_app {
    use super::{default_config_path, default_cred_path, workspace_state, DesktopController};
    use serde_json::Value;
    use std::{path::PathBuf, sync::{Arc, Mutex}, time::{SystemTime, UNIX_EPOCH}};
    use tauri::{menu::{Menu, MenuItem}, tray::TrayIconBuilder, Emitter};
    use tauri_plugin_deep_link::DeepLinkExt;
    use tauri_plugin_dialog::DialogExt;

    type SharedController = Arc<Mutex<DesktopController>>;

    fn now_ms() -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_millis() as u64).unwrap_or(0)
    }

    fn lock_controller<'a>(state: &'a tauri::State<'_, SharedController>) -> Result<std::sync::MutexGuard<'a, DesktopController>, String> {
        state.lock().map_err(|_| "desktop controller lock poisoned".to_string())
    }

    #[tauri::command]
    fn get_connected_state() -> workspace_state::ConnectedWorkspaceState {
        DesktopController::connected_state()
    }

    #[tauri::command]
    fn pick_folder(app: tauri::AppHandle) -> Option<String> {
        app.dialog().file().blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned())
    }

    #[tauri::command]
    fn toggle_pause(state: tauri::State<'_, SharedController>) -> Result<&'static str, String> {
        Ok(lock_controller(&state)?.toggle_pause().as_str())
    }

    #[tauri::command]
    fn stage_pair_link(app: tauri::AppHandle, state: tauri::State<'_, SharedController>, raw_url: String) -> Result<super::deep_link::PendingPairConfirmation, String> {
        let pending = lock_controller(&state)?.stage_deep_link(&raw_url, now_ms())?;
        app.emit("pair-confirmation-requested", &pending).map_err(|error| error.to_string())?;
        Ok(pending)
    }

    #[tauri::command]
    fn cancel_pair(state: tauri::State<'_, SharedController>, confirmation_id: String) -> Result<bool, String> {
        Ok(lock_controller(&state)?.cancel_confirmation(&confirmation_id))
    }

    #[tauri::command]
    fn confirm_pair(
        state: tauri::State<'_, SharedController>, confirmation_id: String, raw_folders: Vec<String>,
        config_path: String, cred_path: String, token_path: String,
    ) -> Result<Value, String> {
        lock_controller(&state)?.confirm_and_pair(
            &confirmation_id, raw_folders, &PathBuf::from(config_path), &PathBuf::from(cred_path), &PathBuf::from(token_path), now_ms(),
        )
    }

    #[tauri::command]
    fn run_doctor(config_path: String, cred_path: String) -> Result<String, String> {
        DesktopController::doctor_report_json(&PathBuf::from(config_path), &PathBuf::from(cred_path))
    }

    pub fn run() {
        let controller: SharedController = Arc::new(Mutex::new(DesktopController::new()));
        tauri::Builder::default()
            .plugin(tauri_plugin_deep_link::init())
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(Vec::<&str>::new())))
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(controller.clone())
            .invoke_handler(tauri::generate_handler![get_connected_state, pick_folder, toggle_pause, stage_pair_link, cancel_pair, confirm_pair, run_doctor])
            .setup(move |app| {
                let toggle = MenuItem::with_id(app, "toggle_pause", "Active / Pause", true, None::<&str>)?;
                let doctor = MenuItem::with_id(app, "doctor", "Doctor", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&toggle, &doctor, &quit])?;
                let menu_controller = controller.clone();
                TrayIconBuilder::new()
                    .menu(&menu)
                    .tooltip("Paperwork Bot")
                    .on_menu_event(move |app, event| match event.id.as_ref() {
                        "toggle_pause" => if let Ok(mut guard) = menu_controller.lock() {
                            let status = guard.toggle_pause().as_str();
                            let _ = toggle.set_text(if status == "Active" { "Active / Pause" } else { "Paused / Resume" });
                        },
                        "doctor" => {
                            let report = match (default_config_path(), default_cred_path()) {
                                (Ok(config), Ok(cred)) => DesktopController::doctor_report_json(&config, &cred),
                                _ => Err("cannot determine default endpoint paths".to_string()),
                            };
                            let _ = app.emit("doctor-report", report);
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .build(app)?;

                let deep_link_controller = controller.clone();
                let deep_link_handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        if let Ok(mut guard) = deep_link_controller.lock() {
                            if let Ok(pending) = guard.stage_deep_link(url.as_str(), now_ms()) {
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
    fn pairing_is_impossible_without_a_staged_confirmation() {
        let dir = unique_temp_dir("gate");
        let mut controller = DesktopController::new();
        let error = controller
            .confirm_and_pair("missing-confirmation", vec!["/tmp:ro".into()], &dir.join("endpoint.json"), &dir.join("credentials.json"), &dir.join("device.token"), 10)
            .unwrap_err();
        assert!(error.contains("unknown or already consumed") && !dir.join("endpoint.json").exists());
    }
}
