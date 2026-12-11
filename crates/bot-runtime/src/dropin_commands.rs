// Portions adapted from facebookincubator/muse-gadget-sdk (linux/src/musegadget/commands.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Owner drop-in commands: each owner-only `commands.d/<name>.json` declares one command that the
//! server may invoke by name. Files are read without following symlinks, validated strictly, advertised
//! as `dropin:<name>` descriptors and executed directly (never through a shell) with a scrubbed env.
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const DROPIN_COMMAND_PREFIX: &str = "__paperwork_dropin__:";
pub const DROPIN_REFUSED: &str = "unknown_or_invalid_dropin_command";
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MAX_TIMEOUT_MS: u64 = 600_000;
pub const MAX_FILE_BYTES: usize = 64 * 1024;
pub const MAX_DROPIN_CATALOG_BYTES: usize = 32 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const RESERVED_PREFIXES: [&str; 5] = ["system.", "file.", "device.", "link.", "paperwork."];
const KEYS: [&str; 7] = ["description", "exec", "required", "optional", "timeout_ms", "enabled", "require_approval"];
const ENV_ALLOWLIST: [&str; 15] = [
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT",
    "USERPROFILE", "COMSPEC", "PATHEXT",
];

/// `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`, at most 64 chars, outside the reserved prefixes.
pub fn is_valid_name(name: &str) -> bool {
    let segment = |s: &str| s.starts_with(|c: char| c.is_ascii_lowercase()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    name.len() <= 64 && name.split('.').count() >= 2 && name.split('.').all(segment) && !RESERVED_PREFIXES.iter().any(|p| name.starts_with(p))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParamKind { String, Integer, Number, Boolean, Object, Array }
impl ParamKind {
    fn parse(s: &str) -> Option<Self> {
        Some(match s { "string" => Self::String, "integer" => Self::Integer, "number" => Self::Number, "boolean" => Self::Boolean, "object" => Self::Object, "array" => Self::Array, _ => return None })
    }
    /// JSON booleans are never numbers and `integer` rejects fractions.
    fn accepts(self, v: &Value) -> bool {
        match self { Self::String => v.is_string(), Self::Integer => v.is_i64() || v.is_u64(), Self::Number => v.is_number(), Self::Boolean => v.is_boolean(), Self::Object => v.is_object(), Self::Array => v.is_array() }
    }
}

#[derive(Debug, Clone)]
pub struct Param { pub kind: ParamKind, spec: Value }

#[derive(Debug, Clone)]
pub struct DropinCommand {
    pub name: String,
    pub description: String,
    pub argv: Vec<String>,
    pub required: BTreeMap<String, Param>,
    pub optional: BTreeMap<String, Param>,
    pub timeout_ms: u64,
    pub enabled: bool,
    pub require_approval: bool,
}

fn parse_params(value: Option<&Value>, key: &str) -> Result<BTreeMap<String, Param>, String> {
    let Some(value) = value else { return Ok(BTreeMap::new()) };
    let map = value.as_object().filter(|m| m.len() <= 32).ok_or(format!("{key} must be an object of at most 32 parameters"))?;
    map.iter().map(|(name, spec)| {
        let valid_name = name.len() <= 48 && name.starts_with(|c: char| c.is_ascii_alphabetic()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
        let obj = spec.as_object().filter(|o| valid_name && o.keys().all(|k| k == "type" || k == "description"));
        let kind = obj.and_then(|o| o.get("type")?.as_str()).and_then(ParamKind::parse);
        let described = obj.is_some_and(|o| o.get("description").is_none_or(|d| d.as_str().is_some_and(|d| d.chars().count() <= 256)));
        match kind {
            Some(kind) if described => Ok((name.clone(), Param { kind, spec: spec.clone() })),
            _ => Err(format!("{key}.{name} must be {{\"type\": string|integer|number|boolean|object|array, \"description\"?: string}}")),
        }
    }).collect()
}

fn params_json(params: &BTreeMap<String, Param>) -> Value {
    Value::Object(params.iter().map(|(k, p)| (k.clone(), p.spec.clone())).collect::<Map<_, _>>())
}

impl DropinCommand {
    /// Validates one file's contents (`name` is the file stem); strict keys, typed fields, no defaults beyond the spec.
    pub fn parse(name: &str, data: &Value) -> Result<Self, String> {
        if !is_valid_name(name) { return Err("invalid or reserved command name".into()); }
        let obj = data.as_object().ok_or("the file must hold a JSON object")?;
        if let Some(key) = obj.keys().find(|k| !KEYS.contains(&k.as_str())) { return Err(format!("unknown key: {key}")); }
        let description = obj.get("description").and_then(Value::as_str).map(str::trim).filter(|d| !d.is_empty() && d.chars().count() <= 512).ok_or("description is required (1-512 chars)")?;
        let argv: Vec<String> = obj.get("exec").and_then(Value::as_array).filter(|a| !a.is_empty())
            .and_then(|a| a.iter().map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned)).collect()).ok_or("exec must be a non-empty list of non-empty strings")?;
        if !Path::new(&argv[0]).is_absolute() { return Err("exec must start with the program's absolute path".into()); }
        let (required, optional) = (parse_params(obj.get("required"), "required")?, parse_params(obj.get("optional"), "optional")?);
        if required.keys().any(|k| optional.contains_key(k)) { return Err("a parameter is both required and optional".into()); }
        let timeout_ms = match obj.get("timeout_ms") { None => DEFAULT_TIMEOUT_MS, Some(v) => v.as_u64().filter(|t| (1..=MAX_TIMEOUT_MS).contains(t)).ok_or("timeout_ms must be an integer from 1 to 600000")? };
        let flag = |key: &str, default: bool| obj.get(key).map_or(Ok(default), |v| v.as_bool().ok_or(format!("{key} must be a boolean")));
        Ok(Self { name: name.into(), description: description.into(), argv, required, optional, timeout_ms, enabled: flag("enabled", true)?, require_approval: flag("require_approval", false)? })
    }

    /// The `dropin:<name>` entry advertised in `detectedClis` (shape of the server's `dropInSpecSchema`).
    pub fn descriptor(&self) -> Value {
        let mut spec = json!({ "id": format!("dropin:{}", self.name), "name": self.name, "description": self.description, "timeoutMs": self.timeout_ms });
        for (key, params) in [("required", &self.required), ("optional", &self.optional)] {
            if !params.is_empty() { spec[key] = params_json(params); }
        }
        if self.require_approval { spec["requireApproval"] = json!(true); }
        spec
    }

    /// Params must be an object with every required key, no undeclared keys and correctly typed values.
    pub fn validate_params(&self, params: &Value) -> Result<(), String> {
        let obj = params.as_object().ok_or("invalid_dropin_params: params must be an object")?;
        if let Some(key) = self.required.keys().find(|k| !obj.contains_key(*k)) { return Err(format!("invalid_dropin_params: {key} is required")); }
        for (key, value) in obj {
            let param = self.required.get(key).or_else(|| self.optional.get(key)).ok_or(format!("invalid_dropin_params: unknown key {key}"))?;
            if !param.kind.accepts(value) { return Err(format!("invalid_dropin_params: {key} must be {:?}", param.kind).to_lowercase()); }
        }
        Ok(())
    }

    /// Runs `argv` directly (no shell) in `cwd` with a scrubbed env, params as JSON on stdin, bounded by the
    /// declared timeout. A JSON-object stdout is the result; other output is wrapped as `{"output": ...}`.
    pub fn run(&self, params: &Value, cwd: &Path) -> Result<Value, String> {
        let mut cmd = Command::new(&self.argv[0]);
        cmd.args(&self.argv[1..]).current_dir(cwd).env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        cmd.envs(std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(|k| ENV_ALLOWLIST.iter().any(|a| a.eq_ignore_ascii_case(k)))));
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        let mut child = cmd.spawn().map_err(|e| format!("dropin_spawn_failed: {}", e.kind()))?;
        if let Some(mut stdin) = child.stdin.take() { let _ = stdin.write_all(params.to_string().as_bytes()); }
        let (out, err) = (child.stdout.take().ok_or("dropin_pipe_failed")?, child.stderr.take().ok_or("dropin_pipe_failed")?);
        let (out, err) = (std::thread::spawn(move || drain(out)), std::thread::spawn(move || drain(err)));
        let deadline = Instant::now() + Duration::from_millis(self.timeout_ms);
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|_| "dropin_wait_failed")? { break Some(status); }
            if Instant::now() >= deadline {
                #[cfg(unix)]
                let _ = Command::new("kill").args(["-9", &format!("-{}", child.id())]).status();
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let (out, err) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
        let status = status.ok_or("dropin_timeout")?;
        if !status.success() {
            let tail = crate::token::redact_secrets(crate::line_redactor::redact_output_bytes(&err).trim());
            return Err(format!("dropin_exit_{}: {}", status.code().unwrap_or(-1), tail.chars().take(200).collect::<String>()));
        }
        let out = crate::line_redactor::redact_output_bytes(&out);
        Ok(match serde_json::from_str::<Value>(&out) {
            Ok(v) if v.is_object() => v,
            _ => json!({ "output": out }),
        })
    }
}

/// Reads to EOF keeping at most `MAX_OUTPUT_BYTES`, draining the rest so the child never blocks.
fn drain<R: Read>(mut reader: R) -> Vec<u8> {
    let mut kept = Vec::new();
    let _ = (&mut reader).take(MAX_OUTPUT_BYTES as u64).read_to_end(&mut kept);
    let _ = std::io::copy(&mut reader, &mut std::io::sink());
    kept
}

/// Validated drop-in commands keyed by name; its serialized descriptors never exceed `MAX_DROPIN_CATALOG_BYTES`.
#[derive(Debug, Clone, Default)]
pub struct DropinCatalog { commands: BTreeMap<String, DropinCommand> }

impl DropinCatalog {
    pub fn get(&self, name: &str) -> Option<&DropinCommand> { self.commands.get(name) }
    pub fn is_empty(&self) -> bool { self.commands.is_empty() }

    /// Steps (1)-(3) of the dispatch exemption: `command` is exactly `__paperwork_dropin__:<valid name>`, the name is
    /// registered, and `args` is empty or one JSON object passing the declared parameter types. Any miss is `None`-like.
    pub fn resolve(&self, command: &str, args: &[String]) -> Result<(&DropinCommand, Value), String> {
        let refused = || DROPIN_REFUSED.to_string();
        let cmd = command.strip_prefix(DROPIN_COMMAND_PREFIX).filter(|n| is_valid_name(n)).and_then(|n| self.get(n)).ok_or_else(refused)?;
        let params = match args { [] => json!({}), [one] => serde_json::from_str(one).map_err(|_| refused())?, _ => return Err(refused()) };
        cmd.validate_params(&params).map_err(|_| refused())?;
        Ok((cmd, params))
    }
    pub fn descriptors(&self) -> Vec<Value> { self.commands.values().map(DropinCommand::descriptor).collect() }
    fn serialized_len(&self) -> usize { serde_json::to_string(&self.descriptors()).map_or(usize::MAX, |s| s.len()) }

    /// Builds the catalog from `(file name, bytes)` pairs: invalid, disabled or over-budget commands are skipped.
    pub fn from_files(files: Vec<(String, Vec<u8>)>) -> Self {
        let mut catalog = Self::default();
        for (file, raw) in files {
            let name = file.strip_suffix(".json").unwrap_or(&file);
            let parsed = serde_json::from_slice::<Value>(&raw).map_err(|_| "not valid JSON".to_string()).and_then(|v| DropinCommand::parse(name, &v));
            match parsed {
                Ok(cmd) if !cmd.enabled => {}
                Ok(cmd) => {
                    catalog.commands.insert(cmd.name.clone(), cmd);
                    if catalog.serialized_len() > MAX_DROPIN_CATALOG_BYTES {
                        catalog.commands.remove(name);
                        eprintln!("skipping drop-in {file}: catalog would exceed {MAX_DROPIN_CATALOG_BYTES} bytes");
                    }
                }
                Err(why) => eprintln!("skipping drop-in {file}: {why}"),
            }
        }
        catalog
    }

    /// Loads `dir` (normally `commands.d/`); an unreadable or untrusted directory yields an empty catalog.
    pub fn load(dir: &Path) -> Self {
        match read_files(dir) {
            Ok(files) => Self::from_files(files),
            Err(why) => { eprintln!("drop-in commands disabled: {why}"); Self::default() }
        }
    }
}

#[cfg(unix)]
fn read_files(dir: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    paperwork_ops_control::nofollow_dir::read_owned_json_files(dir, MAX_FILE_BYTES)
}

/// Windows: reparse points (symlinks, junctions) are refused on the directory and, after opening
/// with `FILE_FLAG_OPEN_REPARSE_POINT`, on the opened handle's own attributes.
#[cfg(windows)]
fn read_files(dir: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const REPARSE_ATTRIBUTE: u32 = 0x0400;
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("dropin_dir_open_failed: {e}")),
    };
    if !meta.is_dir() || meta.file_attributes() & REPARSE_ATTRIBUTE != 0 { return Err("dropin_dir_untrusted: not a plain directory".into()); }
    let mut names: Vec<String> = std::fs::read_dir(dir).map_err(|e| format!("dropin_dir_open_failed: {e}"))?
        .filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| n.len() > 5 && n.ends_with(".json")).collect();
    names.sort();
    let mut files = Vec::new();
    for name in names {
        let read = || -> Result<Vec<u8>, String> {
            let file = std::fs::OpenOptions::new().read(true).custom_flags(OPEN_REPARSE_POINT).open(dir.join(&name)).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if meta.file_attributes() & REPARSE_ATTRIBUTE != 0 || !meta.is_file() { return Err("not a plain regular file".into()); }
            let mut raw = Vec::new();
            file.take(MAX_FILE_BYTES as u64 + 1).read_to_end(&mut raw).map_err(|e| e.to_string())?;
            if raw.len() > MAX_FILE_BYTES { return Err(format!("larger than {MAX_FILE_BYTES} bytes")); }
            Ok(raw)
        };
        match read() { Ok(raw) => files.push((name, raw)), Err(why) => eprintln!("skipping drop-in file {name}: {why}") }
    }
    Ok(files)
}
