//! Owner drop-in commands: strict parsing, TOCTOU-safe loading, direct exec, and the narrow dispatch exemption.
use paperwork_bot_runtime::command_guard::{ConsumedApprovals, EndpointApprovalAttestation};
use paperwork_bot_runtime::dropin_commands::{is_valid_name, DropinCatalog, DropinCommand, DROPIN_REFUSED, MAX_DROPIN_CATALOG_BYTES};
use paperwork_bot_runtime::endpoint_protocol::DetectedCli;
use serde_json::{json, Value};

fn parse(name: &str, data: Value) -> Result<DropinCommand, String> { DropinCommand::parse(name, &data) }
fn base() -> Value { json!({ "description": "Pump control", "exec": [if cfg!(windows) { "C:\\Windows\\System32\\cmd.exe" } else { "/bin/cat" }] }) }
fn with(extra: Value) -> Value {
    let mut v = base();
    v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    v
}

#[test]
fn names_follow_the_dotted_lowercase_grammar_and_reserved_prefixes_are_refused() {
    for ok in ["pump.set", "a.b_c.d9", "sensors.read"] { assert!(is_valid_name(ok), "{ok}"); }
    for bad in ["pump", "Pump.set", ".a.b", "a..b", "a.b.", "1a.b", "a.b-c", "a. b", "system.run", "file.read", "device.x", "link.error_report", "paperwork.admin"] {
        assert!(!is_valid_name(bad), "{bad}");
        assert!(parse(bad, base()).is_err(), "{bad}");
    }
    assert!(!is_valid_name(&format!("a.{}", "b".repeat(63))) && is_valid_name(&format!("a.{}", "b".repeat(62))));
}

#[test]
fn parse_enforces_strict_keys_types_defaults_and_bounds() {
    let cmd = parse("pump.set", with(json!({ "required": { "on": { "type": "boolean" } }, "optional": { "level": { "type": "integer", "description": "0-9" } } }))).unwrap();
    assert_eq!((cmd.timeout_ms, cmd.enabled, cmd.require_approval), (30_000, true, false));
    let cases = [
        with(json!({ "surprise": 1 })), json!({ "exec": ["/bin/cat"] }), with(json!({ "description": "  " })), with(json!({ "exec": [] })),
        with(json!({ "exec": ["bin/cat"] })), with(json!({ "exec": ["/bin/cat", ""] })), with(json!({ "timeout_ms": 0 })),
        with(json!({ "timeout_ms": 600_001 })), with(json!({ "timeout_ms": true })), with(json!({ "timeout_ms": 1.5 })),
        with(json!({ "enabled": "yes" })), with(json!({ "require_approval": 1 })), with(json!({ "required": { "a": { "type": "bool" } } })),
        with(json!({ "required": { "a": { "type": "string", "extra": 1 } } })), with(json!({ "required": { "__proto__": { "type": "string" } } })),
        with(json!({ "required": { "a": { "type": "string" } }, "optional": { "a": { "type": "string" } } })), json!([1]),
    ];
    for (i, case) in cases.into_iter().enumerate() { assert!(parse("pump.set", case).is_err(), "case {i}"); }
    assert_eq!(parse("pump.set", with(json!({ "timeout_ms": 600_000, "require_approval": true }))).unwrap().timeout_ms, 600_000);
}

#[test]
fn params_are_typed_json_booleans_are_never_numbers() {
    let cmd = parse("t.p", with(json!({ "required": { "n": { "type": "integer" } }, "optional": { "x": { "type": "number" }, "s": { "type": "string" }, "b": { "type": "boolean" } } }))).unwrap();
    for ok in [json!({ "n": 1 }), json!({ "n": -3, "x": 2.5, "s": "a", "b": false }), json!({ "n": 1, "x": 4 })] { cmd.validate_params(&ok).unwrap(); }
    for bad in [json!({}), json!({ "n": true }), json!({ "n": 1.5 }), json!({ "n": 1, "x": false }), json!({ "n": 1, "s": 5 }), json!({ "n": 1, "zzz": 1 }), json!([1]), json!("n")] {
        assert!(cmd.validate_params(&bad).is_err(), "{bad}");
    }
}

#[test]
fn descriptors_match_the_server_shape_and_only_strict_ones_are_advertised() {
    let cmd = parse("pump.set", with(json!({ "required": { "on": { "type": "boolean", "description": "true for on" } }, "timeout_ms": 10_000, "require_approval": true }))).unwrap();
    let d = cmd.descriptor();
    assert_eq!(d, json!({ "id": "dropin:pump.set", "name": "pump.set", "description": "Pump control", "timeoutMs": 10_000,
        "required": { "on": { "type": "boolean", "description": "true for on" } }, "requireApproval": true }));
    assert!(matches!(DetectedCli::dropin(d.clone()), Some(DetectedCli::Dropin(_))));
    assert_eq!(serde_json::to_value(DetectedCli::dropin(d.clone()).unwrap()).unwrap(), d);
    for forged in [json!({ "id": "dropin:other.name", "name": "pump.set", "description": "x" }), json!({ "id": "dropin:system.run", "name": "system.run", "description": "x" }),
        with_key(&d, "stack", json!("x")), json!({ "id": "dropin:a.b" })] { assert!(DetectedCli::dropin(forged).is_none()); }
}

fn with_key(v: &Value, key: &str, value: Value) -> Value { let mut v = v.clone(); v[key] = value; v }

#[test]
fn catalog_skips_invalid_disabled_and_over_budget_commands() {
    let file = |name: &str, body: Value| (format!("{name}.json"), body.to_string().into_bytes());
    let catalog = DropinCatalog::from_files(vec![file("ok.one", base()), file("off.one", with(json!({ "enabled": false }))), file("bad", base()), ("raw.two.json".into(), b"{nope".to_vec())]);
    assert_eq!(catalog.descriptors().len(), 1);
    assert!(catalog.get("ok.one").is_some() && catalog.get("off.one").is_none());
    let big = "d".repeat(512);
    let many = (0..120).map(|i| file(&format!("bulk.cmd{i:03}"), with(json!({ "description": big }))));
    let catalog = DropinCatalog::from_files(many.collect());
    let size = serde_json::to_string(&catalog.descriptors()).unwrap().len();
    assert!(size <= MAX_DROPIN_CATALOG_BYTES && size > MAX_DROPIN_CATALOG_BYTES - 700, "size {size}");
    assert!(catalog.descriptors().len() < 120 && catalog.get("bulk.cmd000").is_some());
}

#[cfg(unix)]
mod unix {
    use super::*;
    use paperwork_bot_runtime::endpoint_dispatch::{execute_endpoint_task_with_dropins, task_request, EndpointTaskRequest, GuardedRun};
    use paperwork_bot_runtime::local_tools::{FolderGrant, FolderMode};
    use paperwork_bot_runtime::token::sha256_hex;
    use ring::{digest, hmac};
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::{fs, path::Path, time::Instant};

    fn put(dir: &Path, name: &str, body: &Value, mode: u32) {
        fs::write(dir.join(name), body.to_string()).unwrap();
        fs::set_permissions(dir.join(name), fs::Permissions::from_mode(mode)).unwrap();
    }
    fn commands_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("dropin-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        fs::set_permissions(&d, fs::Permissions::from_mode(0o700)).unwrap();
        d
    }

    #[test]
    fn loader_rejects_symlinks_loose_permissions_and_oversize_files() {
        let d = commands_dir("load");
        put(&d, "good.cmd.json", &base(), 0o644);
        put(&d, "loose.cmd.json", &base(), 0o666);
        put(&d, "group.cmd.json", &base(), 0o664);
        put(&d, "big.cmd.json", &with(json!({ "description": "x".repeat(70_000) })), 0o600);
        symlink(d.join("good.cmd.json"), d.join("link.cmd.json")).unwrap();
        let names: Vec<_> = DropinCatalog::load(&d).descriptors().iter().map(|v| v["name"].as_str().unwrap().to_owned()).collect();
        assert_eq!(names, ["good.cmd"]);
        let link = d.with_extension("lnk");
        symlink(&d, &link).unwrap();
        assert!(DropinCatalog::load(&link).is_empty(), "a symlinked directory is never read");
        fs::set_permissions(&d, fs::Permissions::from_mode(0o770)).unwrap();
        assert!(DropinCatalog::load(&d).is_empty(), "a group-writable directory is never read");
        assert!(DropinCatalog::load(&d.join("missing")).is_empty());
        let _ = (fs::remove_file(&link), fs::remove_dir_all(&d));
    }

    #[test]
    fn exec_is_direct_scrubbed_bounded_and_reports_failures() {
        std::env::set_var("PAPERWORK_ENDPOINT_TOKEN", "pcp_secret_for_test");
        let cwd = std::env::temp_dir();
        let cmd = |exec: Value, extra: Value| DropinCommand::parse("t.run", &with_exec(exec, extra)).unwrap();
        let echoed = cmd(json!(["/bin/cat"]), json!({})).run(&json!({ "a": 1 }), &cwd).unwrap();
        assert_eq!(echoed, json!({ "a": 1 }), "params arrive as JSON on stdin; a JSON object stdout is the result");
        let literal = cmd(json!(["/bin/echo", "$HOME;touch pwned|`id`"]), json!({})).run(&json!({}), &cwd).unwrap();
        assert_eq!(literal, json!({ "output": "$HOME;touch pwned|`id`\n" }), "no shell expansion");
        let env = cmd(json!(["/usr/bin/env"]), json!({})).run(&json!({}), &cwd).unwrap()["output"].as_str().unwrap().to_owned();
        assert!(!env.contains("PAPERWORK_") && !env.contains("pcp_secret") && env.contains("PATH="), "{env}");
        let started = Instant::now();
        let slow = cmd(json!(["/bin/sleep", "5"]), json!({ "timeout_ms": 150 })).run(&json!({}), &cwd);
        assert_eq!(slow.unwrap_err(), "dropin_timeout");
        assert!(started.elapsed().as_secs() < 3);
        assert!(cmd(json!(["/bin/sh", "-c", "echo oops >&2; exit 3"]), json!({})).run(&json!({}), &cwd).unwrap_err().starts_with("dropin_exit_3: oops"));
        assert!(cmd(json!(["/nonexistent/prog"]), json!({})).run(&json!({}), &cwd).unwrap_err().starts_with("dropin_spawn_failed"));
    }

    fn with_exec(exec: Value, extra: Value) -> Value { let mut v = with(extra); v["exec"] = exec; v }

    struct Env { dir: std::path::PathBuf, grants: Vec<FolderGrant>, consumed: ConsumedApprovals, catalog: DropinCatalog }
    impl Env {
        fn new(tag: &str) -> Self {
            let dir = commands_dir(tag).canonicalize().unwrap();
            let file = |n: &str, b: Value| (format!("{n}.json"), b.to_string().into_bytes());
            let catalog = DropinCatalog::from_files(vec![
                file("echo.say", with(json!({ "optional": { "x": { "type": "integer" } } }))),
                file("gated.say", with(json!({ "require_approval": true, "optional": { "x": { "type": "integer" } } }))),
            ]);
            Self { grants: vec![FolderGrant { path: dir.clone(), mode: FolderMode::Rw }], dir, consumed: ConsumedApprovals::default(), catalog }
        }
        fn attest(&self, task: &str, line: &str, cwd: &str) -> EndpointApprovalAttestation {
            let (grant_id, scope, expires_at_ms) = ("g1".to_string(), "once".to_string(), 1_000_000u64);
            let msg = format!("v1|co|dev|{task}|{}|{cwd}|{grant_id}|{scope}|{expires_at_ms}", sha256_hex(line));
            let key = hmac::Key::new(hmac::HMAC_SHA256, digest::digest(&digest::SHA256, b"paperwork-approval-v1:hash1").as_ref());
            let mac_hex = hmac::sign(&key, msg.as_bytes()).as_ref().iter().map(|b| format!("{b:02x}")).collect();
            EndpointApprovalAttestation { grant_id, scope, command_sha256: sha256_hex(line), cwd: cwd.into(), expires_at_ms, mac_hex }
        }
        fn run(&self, task: &str, req: &EndpointTaskRequest, att: Option<&EndpointApprovalAttestation>) -> (bool, Value, Option<String>) {
            let run = GuardedRun { company_id: "co", device_id: "dev", token_hash_hex: "hash1", attestation: att, request_context: None, consumed: &self.consumed, now_ms: 900_000 };
            let (result, _meta) = execute_endpoint_task_with_dropins(task, &self.grants, req, &run, &self.catalog);
            (result.ok, result.output, result.error)
        }
        fn request(&self, command: &str, args: Value) -> EndpointTaskRequest {
            task_request(&json!({ "kind": "shell_exec", "targetPath": self.dir, "command": command, "args": args })).unwrap()
        }
    }

    #[test]
    fn registered_dropin_runs_and_every_other_prefix_use_fails_closed() {
        let env = Env::new("dispatch");
        let ok = env.request("__paperwork_dropin__:echo.say", json!(["{\"x\":7}"]));
        assert!(matches!(ok, EndpointTaskRequest::RunDropin { .. }));
        assert_eq!(env.run("t1", &ok, None), (true, json!({ "x": 7 }), None));
        let refused = |r: (bool, Value, Option<String>)| assert_eq!((r.0, r.2.as_deref()), (false, Some(DROPIN_REFUSED)), "{r:?}");
        for args in [json!(["{\"x\":true}"]), json!(["{\"x\":1.5}"]), json!(["{\"nope\":1}"]), json!(["[1]"]), json!(["not json"]), json!(["{}", "{}"])] {
            refused(env.run("t2", &env.request("__paperwork_dropin__:echo.say", args), None));
        }
        for name in ["bad.cmd", "system.run", "echo.say;id", "ECHO.say", "echo", ""] { refused(env.run("t3", &env.request(&format!("__paperwork_dropin__:{name}"), json!([])), None)); }
        let marker = env.dir.join("pwned");
        let spoof = EndpointTaskRequest::RunShell { cwd: env.dir.to_string_lossy().into(), command: format!("__paperwork_dropin__:bad.cmd; touch {}", marker.display()), timeout_ms: None };
        refused(env.run("t4", &spoof, None));
        let cwd = env.dir.to_string_lossy().to_string();
        let att = env.attest("t5", &format!("__paperwork_dropin__:bad.cmd; touch {}", marker.display()), &cwd);
        refused(env.run("t5", &spoof, Some(&att))); // even a valid approval never reaches `sh -c`
        assert!(!marker.exists());
        let _ = fs::remove_dir_all(&env.dir);
    }

    #[test]
    fn require_approval_needs_a_bound_single_use_attestation() {
        let env = Env::new("approval");
        let cwd = env.dir.to_string_lossy().to_string();
        let line = "__paperwork_dropin__:gated.say '{\"x\":1}'";
        let req = env.request("__paperwork_dropin__:gated.say", json!(["{\"x\":1}"]));
        assert_eq!(env.run("a1", &req, None).2.as_deref(), Some("dropin_requires_approval"));
        let wrong = env.attest("a1", "__paperwork_dropin__:gated.say '{\"x\":2}'", &cwd);
        assert!(env.run("a1", &req, Some(&wrong)).2.unwrap().starts_with("dropin_approval_rejected"));
        let good = env.attest("a2", line, &cwd);
        assert_eq!(env.run("a2", &req, Some(&good)), (true, json!({ "x": 1 }), None));
        let replay = env.run("a2", &req, Some(&good)).2.unwrap();
        assert!(replay.contains("attestation replay rejected"), "{replay}");
        let _ = fs::remove_dir_all(&env.dir);
    }
}
