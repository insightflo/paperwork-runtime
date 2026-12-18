//! Tauri app-shell integration for the desktop companion: tray menu construction and tray event
//! handling (including the keep-awake toggle, off by default) plus the IPC command surface.
//!
//! Tauri's `app.exit` skips managed-state destructors, so the quit item stops the keep-awake guard
//! explicitly before exiting.

use super::keep_awake::{KeepAwakeGuard, KeepAwakeStatus};
use super::{deep_link, default_config_path, default_cred_path, workspace_state, DesktopController};
use serde_json::Value;
use std::error::Error;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub type SharedController = Arc<Mutex<DesktopController>>;
pub type SharedKeepAwake = Arc<KeepAwakeGuard>;

const MENU_TOGGLE_PAUSE: &str = "toggle_pause";
const MENU_KEEP_AWAKE: &str = "keep_awake";
const MENU_DOCTOR: &str = "doctor";
const MENU_QUIT: &str = "quit";
const KEEP_AWAKE_LABEL: &str = "화면 잠자기 방지 (Keep Awake)";
const DOCTOR_LABEL: &str = "Doctor (Check Status)";

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_millis() as u64).unwrap_or(0)
}

fn lock_controller<'a>(state: &'a tauri::State<'_, SharedController>) -> Result<MutexGuard<'a, DesktopController>, String> {
    state.lock().map_err(|_| "desktop controller lock poisoned".to_string())
}

struct TrayItems {
    pause: MenuItem<tauri::Wry>,
    keep_awake: CheckMenuItem<tauri::Wry>,
}

pub struct TrayController {
    pub controller: SharedController,
    pub keep_awake: SharedKeepAwake,
    items: Mutex<Option<TrayItems>>,
}

impl TrayController {
    pub fn new(controller: SharedController, keep_awake: SharedKeepAwake) -> Self {
        Self { controller, keep_awake, items: Mutex::new(None) }
    }

    /// Builds the tray menu and installs the tray event handler.
    pub fn install(self: &Arc<Self>, app: &AppHandle) -> Result<(), Box<dyn Error>> {
        let pause = MenuItem::with_id(app, MENU_TOGGLE_PAUSE, "Active / Pause", true, None::<&str>)?;
        let keep_awake = CheckMenuItem::with_id(app, MENU_KEEP_AWAKE, KEEP_AWAKE_LABEL, true, false, None::<&str>)?;
        let doctor = MenuItem::with_id(app, MENU_DOCTOR, DOCTOR_LABEL, true, None::<&str>)?;
        let quit = MenuItem::with_id(app, MENU_QUIT, "Quit", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&pause, &keep_awake, &doctor, &quit])?;
        *self.items() = Some(TrayItems { pause, keep_awake });
        let tray = Arc::clone(self);
        TrayIconBuilder::new()
            .menu(&menu)
            .tooltip("Paperwork Bot")
            .on_menu_event(move |app, event| tray.handle_menu_event(app, event))
            .build(app)?;
        Ok(())
    }

    fn handle_menu_event(&self, app: &AppHandle, event: MenuEvent) {
        match event.id.as_ref() {
            MENU_TOGGLE_PAUSE => {
                let items = self.items();
                let pause = items.as_ref().map(|items| &items.pause);
                if let (Ok(mut guard), Some(pause)) = (self.controller.lock(), pause) {
                    let status = guard.toggle_pause().as_str();
                    let _ = pause.set_text(if status == "Active" { "Active / Pause" } else { "Paused / Resume" });
                }
            }
            MENU_KEEP_AWAKE => {
                let _ = self.set_keep_awake(app, !self.keep_awake.is_enabled());
            }
            MENU_DOCTOR => {
                let summary = match (default_config_path(), default_cred_path()) {
                    (Ok(config), Ok(cred)) => DesktopController::doctor_summary(&config, &cred),
                    _ => Err("cannot determine default endpoint paths".to_string()),
                };
                let (message, kind) = match &summary {
                    Ok(summary) => {
                        let failures = if summary.failed_checks.is_empty() {
                            "No failed checks.".to_string()
                        } else {
                            format!("Failed checks:\n{}", summary.failed_checks.join("\n"))
                        };
                        let kind = if summary.overall_ok { MessageDialogKind::Info } else { MessageDialogKind::Warning };
                        (format!("{}\n\n{failures}", summary.headline), kind)
                    }
                    Err(error) => (format!("Doctor could not complete.\n\n{error}"), MessageDialogKind::Error),
                };
                app.dialog().message(message).title("Paperwork Bot Doctor").kind(kind).show(|_| {});
                let report = summary.as_ref().map(|summary| summary.raw_json.clone()).map_err(|error| error.clone());
                let _ = app.emit("doctor-report", report);
                let _ = app.emit("doctor-summary", summary);
            }
            MENU_QUIT => {
                self.keep_awake.shutdown();
                app.exit(0);
            }
            _ => {}
        }
    }

    /// Shared by the tray toggle and the `set_keep_awake` command so both stay in sync; failures are
    /// emitted to the UI instead of being swallowed.
    pub fn set_keep_awake(&self, app: &AppHandle, enabled: bool) -> Result<KeepAwakeStatus, String> {
        let result = self.keep_awake.set_enabled(enabled);
        if let Err(error) = &result {
            let _ = app.emit("keep-awake-error", error.clone());
        }
        if let Some(keep_awake) = self.items().as_ref().map(|items| &items.keep_awake) {
            let _ = keep_awake.set_checked(self.keep_awake.is_enabled());
        }
        result.map(|_| self.keep_awake.status())
    }

    fn items(&self) -> MutexGuard<'_, Option<TrayItems>> {
        self.items.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[tauri::command]
pub fn get_connected_state() -> workspace_state::ConnectedWorkspaceState { DesktopController::connected_state() }

#[tauri::command]
pub fn pick_folder(app: AppHandle) -> Option<String> {
    app.dialog().file().blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn toggle_pause(state: tauri::State<'_, SharedController>) -> Result<&'static str, String> {
    Ok(lock_controller(&state)?.toggle_pause().as_str())
}

#[tauri::command]
pub fn stage_pair_link(
    app: AppHandle, state: tauri::State<'_, SharedController>, raw_url: String,
) -> Result<deep_link::PendingPairConfirmation, String> {
    let pending = lock_controller(&state)?.stage_deep_link(&raw_url, now_ms())?;
    app.emit("pair-confirmation-requested", &pending).map_err(|error| error.to_string())?;
    Ok(pending)
}

#[tauri::command]
pub fn cancel_pair(state: tauri::State<'_, SharedController>, confirmation_id: String) -> Result<bool, String> {
    Ok(lock_controller(&state)?.cancel_confirmation(&confirmation_id))
}

#[tauri::command]
pub fn confirm_pair(
    state: tauri::State<'_, SharedController>, confirmation_id: String, raw_folders: Vec<String>, config_path: String, cred_path: String, token_path: String,
) -> Result<Value, String> {
    lock_controller(&state)?.confirm_and_pair(
        &confirmation_id,
        raw_folders,
        &PathBuf::from(config_path),
        &PathBuf::from(cred_path),
        &PathBuf::from(token_path),
        now_ms(),
    )
}

#[tauri::command]
pub fn run_doctor(config_path: String, cred_path: String) -> Result<String, String> {
    DesktopController::doctor_report_json(&PathBuf::from(config_path), &PathBuf::from(cred_path))
}

#[tauri::command]
pub fn get_keep_awake(tray: tauri::State<'_, Arc<TrayController>>) -> KeepAwakeStatus {
    tray.keep_awake.status()
}

#[tauri::command]
pub fn set_keep_awake(tray: tauri::State<'_, Arc<TrayController>>, app: AppHandle, enabled: bool) -> Result<KeepAwakeStatus, String> {
    tray.set_keep_awake(&app, enabled)
}
