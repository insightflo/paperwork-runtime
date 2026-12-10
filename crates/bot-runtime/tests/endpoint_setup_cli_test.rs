//! Real-binary integration tests for `setup`, `install-service`, and the Unix installer.
#![cfg(unix)]
#[allow(dead_code)]
mod common;

use common::{assert_failed_cleanly, assert_succeeded_cleanly, bot_command, run, stdout_json, TempDir};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const RAW_TOKEN: &str = "pcp_dev_setup_raw_secret_0123456789abcdef";

fn reply(status: &str, body: &str) -> String {
    format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

fn request_complete(raw: &[u8]) -> bool {
    let Some(start) = raw.windows(4).position(|w| w == b"\r\n\r\n") else { return false };
    let head = String::from_utf8_lossy(&raw[..start]);
    let len = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.trim().eq_ignore_ascii_case("content-length") { value.trim().parse().ok() } else { None }
    }).unwrap_or(0);
    raw.len() >= start + 4 + len
}

fn read_request(stream: &mut TcpStream) -> String {
    stream.set_read_timeout(Some(Duration::from_secs(10))).expect("read timeout");
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    while !request_complete(&raw) {
        let n = stream.read(&mut buf).expect("read request");
        assert!(n > 0, "connection closed before a complete request");
        raw.extend_from_slice(&buf[..n]);
    }
    String::from_utf8(raw).expect("request utf8")
}

/// Two-request mock exposing GET /api/health and POST /api/endpoints/pair.
fn mock_server() -> (String, JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let base = format!("http://{}", listener.local_addr().expect("local addr"));
    let handle = thread::spawn(move || {
        let mut requests = Vec::new();
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().expect("accept mock request");
            let request = read_request(&mut stream);
            let response = if request.starts_with("GET /api/health ") {
                reply("200 OK", "{\"ok\":true}")
            } else if request.starts_with("POST /api/endpoints/pair ") {
                reply("200 OK", &format!("{{\"deviceId\":\"dev-setup\",\"botName\":\"setup-bot\",\"companyId\":\"company-setup\",\"deviceToken\":\"{RAW_TOKEN}\",\"tokenPreview\":\"sha256:safe-preview\"}}"))
            } else {
                reply("404 Not Found", "{\"error\":\"not found\"}")
            };
            stream.write_all(response.as_bytes()).expect("write mock response");
            requests.push(request);
        }
        requests
    });
    (base, handle)
}

fn get_health(base: &str) {
    let addr = base.strip_prefix("http://").expect("loopback base");
    let mut stream = TcpStream::connect(addr).expect("connect health");
    stream.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").expect("write health");
    let mut response = String::new();
    stream.read_to_string(&mut response).expect("read health");
    assert!(response.starts_with("HTTP/1.1 200 OK"), "health response: {response}");
}

fn setup_command(dir: &TempDir, home: &Path) -> Command {
    let mut cmd = bot_command(dir, &["setup"]);
    cmd.env("HOME", home);
    cmd
}

fn output_text(out: &Output) -> String {
    format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
}

fn mode_0600(path: &Path) -> bool {
    fs::metadata(path).expect("file exists").permissions().mode() & 0o777 == 0o600
}

#[test]
fn setup_happy_path_pairs_expands_home_installs_service_and_never_leaks_token() {
    let dir = TempDir::new("setup-ok");
    let home = dir.private_subdir("home");
    fs::create_dir(home.join("Projects")).expect("createProjects");
    let service_dir = dir.join("service");
    let (base, server) = mock_server();
    get_health(&base);

    let mut cmd = setup_command(&dir, &home);
    cmd.arg("--server").arg(&base).arg("--code").arg("abc-234").arg("--name").arg("setup-test")
        .arg("--folder").arg("~/Projects:ro").arg("--service-dir").arg(&service_dir);
    let out = run(cmd, None);
    assert_succeeded_cleanly(&out);
    let summary = stdout_json(&out);
    assert_eq!(summary["ok"], true);
    assert_eq!(summary["deviceId"], "dev-setup");
    assert_eq!(summary["botName"], "setup-bot");
    assert_eq!(summary["companyId"], "company-setup");
    assert_eq!(summary["tokenPreview"], "sha256:safe-preview");
    assert!(summary["doctor"].is_object(), "doctor object missing: {summary}");

    let endpoint = home.join(".paperwork/endpoint.json");
    let credentials = home.join(".paperwork/credentials.json");
    let token = home.join(".paperwork/device.token");
    assert!(mode_0600(&endpoint), "endpoint.json must be 0600");
    assert!(mode_0600(&credentials), "credentials.json must be 0600");
    assert!(mode_0600(&token), "device.token must be 0600");
    let config: Value = serde_json::from_str(&fs::read_to_string(&endpoint).expect("endpoint config")).expect("config json");
    let expanded = format!("{}:ro", home.join("Projects").display());
    assert_eq!(config["allowed_folders"][0], expanded);
    assert!(!config["allowed_folders"][0].as_str().expect("folder string").contains('~'));
    assert_eq!(fs::read_to_string(&token).expect("token file"), RAW_TOKEN);

    let service_file = match std::env::consts::OS {
        "macos" => service_dir.join("si.insightflo.paperwork-bot.plist"),
        "linux" => service_dir.join("paperwork-bot.service"),
        other => panic!("unsupported unix test OS: {other}"),
    };
    assert!(fs::read_to_string(&service_file).expect("service manifest").contains("endpoint-run"));
    let requests = server.join().expect("mock server");
    assert!(requests[1].starts_with("POST /api/endpoints/pair HTTP/1.1"), "request: {}", requests[1]);
    assert!(requests[1].contains("\"code\":\"ABC234\""), "normalized code missing: {}", requests[1]);
    assert!(!output_text(&out).contains(RAW_TOKEN), "raw device token leaked to stdout/stderr");
}

fn assert_setup_rejected_before_writes(dir: &TempDir, server: &str, code: &str) {
    let home = dir.private_subdir("home");
    fs::create_dir(home.join("Projects")).expect("create Projects");
    let service_dir = dir.join("service");
    let mut cmd = setup_command(dir, &home);
    cmd.arg("--server").arg(server).arg("--code").arg(code).arg("--folder").arg("~/Projects:ro")
        .arg("--service-dir").arg(&service_dir);
    let error = assert_failed_cleanly(&run(cmd, None));
    assert!(!error.is_empty());
    assert!(!home.join(".paperwork/endpoint.json").exists(), "endpoint.json must not be created");
    assert!(!home.join(".paperwork/credentials.json").exists(), "credentials.json must not be created");
    assert!(!home.join(".paperwork/device.token").exists(), "device.token must not be created");
    assert!(!service_dir.exists(), "service file must not be created");
}

#[test]
fn invalid_pairing_codes_and_remote_plain_http_fail_closed_before_writes() {
    for code in ["000000", "ABC"] {
        assert_setup_rejected_before_writes(&TempDir::new("setup-bad-code"), "http://127.0.0.1:9", code);
    }
    assert_setup_rejected_before_writes(&TempDir::new("setup-http"), "http://example.com", "ABC234");
}

#[test]
fn install_service_windows_quotes_space_containing_config_path() {
    let dir = TempDir::new("install-windows");
    let service_dir = dir.join("service");
    let config = r"C:\Users\First Last\.paperwork\endpoint.json";
    let mut cmd = bot_command(&dir, &["install-service"]);
    cmd.args(["--os", "windows", "--server", "https://paperwork.example.com", "--name", "windows-laptop", "--no-load"])
        .arg("--config").arg(config).arg("--service-dir").arg(&service_dir);
    let out = run(cmd, None);
    assert_succeeded_cleanly(&out);
    let script = fs::read_to_string(service_dir.join("install-paperwork-bot-task.ps1")).expect("installed ps1");
    assert!(script.contains(r#"-Argument 'endpoint-run --config "C:\Users\First Last\.paperwork\endpoint.json"'"#), "script: {script}");
}

fn current_target() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "aarch64-apple-darwin",
        ("macos", "x86_64") => "x86_64-apple-darwin",
        ("linux", "aarch64") => "aarch64-unknown-linux-gnu",
        ("linux", "x86_64") => "x86_64-unknown-linux-gnu",
        other => panic!("unsupported installer test target: {other:?}"),
    }
}

fn hex_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn make_release(dir: &TempDir) -> (PathBuf, PathBuf, String) {
    let dist = dir.join("dist");
    let payload = dir.join("payload");
    fs::create_dir_all(&dist).expect("dist");
    fs::create_dir_all(&payload).expect("payload");
    let binary = payload.join("paperwork-bot");
    fs::write(&binary, "#!/bin/sh\nexit 0\n").expect("payload binary");
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).expect("payload mode");
    let archive_name = format!("paperwork-bot-{}.tar.gz", current_target());
    let archive = dist.join(&archive_name);
    let status = Command::new("tar").arg("-czf").arg(&archive).arg("-C").arg(&payload).arg("paperwork-bot").status().expect("run tar");
    assert!(status.success(), "tar failed: {status}");
    let digest = hex_digest(&fs::read(&archive).expect("archive bytes"));
    fs::write(dist.join("SHA256SUMS.txt"), format!("{digest}  {archive_name}\n")).expect("checksums");
    (dist, dir.join("bin"), archive_name)
}

fn installer_script() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/install-paperwork-bot.sh")
}

fn run_installer(dist: &Path, bin_dir: &Path) -> Output {
    Command::new("sh").arg(installer_script())
        .arg("--base-url").arg(format!("file://{}", dist.display()))
        .arg("--bin-dir").arg(bin_dir).arg("--no-service")
        .output().expect("run installer")
}

fn assert_tamper_fails(dist: &Path, bin_dir: &Path) {
    let out = run_installer(dist, bin_dir);
    assert!(!out.status.success(), "tampered installer unexpectedly succeeded: {}", output_text(&out));
    assert!(!bin_dir.join("paperwork-bot").exists(), "tampered binary must not be installed");
}

#[test]
fn installer_passes_with_matching_sha256() {
    let dir = TempDir::new("install-sh-ok");
    let (dist, bin_dir, _) = make_release(&dir);
    let out = run_installer(&dist, &bin_dir);
    assert!(out.status.success(), "installer failed: {}", output_text(&out));
    assert!(bin_dir.join("paperwork-bot").is_file(), "binary was not installed");
}

#[test]
fn installer_fails_closed_when_archive_is_tampered() {
    let dir = TempDir::new("install-sh-bad-archive");
    let (dist, bin_dir, archive_name) = make_release(&dir);
    fs::write(dist.join(&archive_name), b"tampered archive").expect("tamper archive");
    assert_tamper_fails(&dist, &bin_dir);
}

#[test]
fn installer_fails_closed_when_checksums_are_tampered() {
    let dir = TempDir::new("install-sh-bad-sums");
    let (dist, bin_dir, archive_name) = make_release(&dir);
    fs::write(dist.join("SHA256SUMS.txt"), format!("{}  {archive_name}\n", "0".repeat(64))).expect("tamper sums");
    assert_tamper_fails(&dist, &bin_dir);
}
