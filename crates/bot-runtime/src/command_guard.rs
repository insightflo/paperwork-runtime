// Portions adapted from facebookincubator/muse-gadget-sdk (linux/examples/command_guard/policy.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Layer-1 command guard (hard `Deny` outranks every `RequireApproval`
//! heuristic) plus the bound, single-use `EndpointApprovalAttestation`.

use crate::command_guard_scope::*;
use crate::local_tools::FolderGrant;
use crate::token::sha256_hex;
use ring::{digest, hmac};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::Path, sync::Mutex};

pub const DEFAULT_MAX_COMMAND_CHARS: usize = 16 * 1024;
/// Read-only commands allowed without approval (metachar-free only).
pub const LITERAL_COMMANDS: [&str; 18] = [
    "ls", "cat", "head", "tail", "wc", "stat", "df", "free", "uptime", "date", "pwd", "whoami", "hostname", "uname",
    "ps", "echo", "env", "id",
];
const TREE_WALKERS: [&str; 5] = ["find", "grep", "du", "tar", "rsync"];
const ESCALATORS: [&str; 4] = ["sudo", "su", "doas", "pkexec"];
const SYSTEM_DESTRUCTIVE: [&str; 4] = ["shutdown", "reboot", "poweroff", "halt"];
const SHELLS: [&str; 5] = ["sh", "bash", "zsh", "dash", "ksh"];
const SENSITIVE_SUFFIXES: [&str; 8] = [
    "/.netrc", "/.npmrc", "/.git-credentials", "/.aws/credentials", "/.kube/config", "/.docker/config.json",
    "/.paperwork/token", "/.config/gcloud/credentials.db",
];
const DROPIN_PREFIX: &str = "__paperwork_dropin__:";
const METACHARS: [char; 15] = [';', '&', '|', '(', ')', '`', '$', '*', '?', '[', '<', '>', '\n', '\r', '\0'];
const TTL_MAX_MS: u64 = 300_000;
const CONSUMED_CAP: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardEffect { Allow, RequireApproval, Deny }

/// `reason` is `"<reason_code>: <detail>"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardVerdict { pub effect: GuardEffect, pub reason: String }

fn verdict(effect: GuardEffect, code: &str, detail: &str) -> GuardVerdict {
    GuardVerdict { effect, reason: format!("{code}: {detail}") }
}

fn base_name(token: &str) -> String {
    token.rsplit(['/', '\\']).next().unwrap_or("").to_ascii_lowercase()
}

fn is_unknown_path(t: &str) -> bool {
    let t = t.trim_end_matches('/');
    let pid = t.strip_prefix("/proc/").is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit()));
    pid || t == "/proc/self" || t.starts_with("/proc/self/") || t == "/dev/fd" || t.starts_with("/dev/fd/")
        || matches!(t, "/dev/stdin" | "/dev/stdout" | "/dev/stderr")
}

fn sensitive_form(form: &str) -> bool {
    let s = form.replace('\\', "/").to_ascii_lowercase();
    let name = s.rsplit('/').next().unwrap_or("");
    (s.contains("/.ssh/") && name.starts_with("id_") && !name.ends_with(".pub"))
        || SENSITIVE_SUFFIXES.iter().any(|x| s.ends_with(x))
        || s.starts_with("/etc/shadow")
        || s.starts_with("/etc/gshadow")
}

/// Checks the lexical, no-follow and symlink-walked forms and, for globs,
/// whether the pattern could expand to a known credential path.
fn is_sensitive(token: &str, cwd: &str) -> bool {
    let abs = resolve_against(token, cwd);
    let mut forms = vec![token.to_string(), normalize_lexical(token), abs.clone()];
    forms.extend(walk_symlinks(&abs));
    if forms.iter().any(|f| sensitive_form(f)) {
        return true;
    }
    let home = home_dir();
    let mut known: Vec<String> = SENSITIVE_SUFFIXES.iter().map(|s| format!("{home}{s}")).collect();
    known.extend(["rsa", "ed25519", "ecdsa", "dsa"].map(|k| format!("{home}/.ssh/id_{k}")));
    known.extend(["/etc/shadow".into(), "/etc/gshadow".into()]);
    abs.contains(['*', '?', '[']) && known.iter().any(|k| glob_match_path(&abs.to_ascii_lowercase(), &k.to_ascii_lowercase()))
}

fn is_system_write(path: &str, cwd: &str) -> bool {
    [normalize_lexical(path), resolve_against(path, cwd)]
        .iter()
        .any(|p| ["/etc/", "/usr/", "/system/", "c:/windows/"].iter().any(|x| p.to_ascii_lowercase().starts_with(x)))
}

/// `rm -r` target that is `/`, `~`, the cwd, an ancestor of it, or a granted root (or its ancestor).
fn dangerous_rm_target(resolved: &str, cwd: &str, roots: &[&str]) -> bool {
    let base = resolved.strip_suffix("/*").map_or(resolved, |b| if b.is_empty() { "/" } else { b });
    let roots: Vec<String> = roots.iter().map(|r| normalize_lexical(r)).collect();
    [base, resolved].iter().any(|r| {
        *r == "/" || *r == home_dir() || *r == cwd || is_strict_ancestor(r, cwd)
            || roots.iter().any(|root| r == root || is_strict_ancestor(r, root))
    })
}

/// Hard-deny rules; each outranks every `RequireApproval` heuristic.
fn hard_denial(command: &str, cwd: &str, roots: &[&str], scope: Option<ScopeEffect>) -> Option<GuardVerdict> {
    let deny = |code: &str, detail: &str| Some(verdict(GuardEffect::Deny, code, detail));
    // Command chains (`;` `&` newline `(` backtick) of pipelines (`|`) of word lists.
    let chains: Vec<Vec<Vec<String>>> = command
        .split([';', '&', '\n', '\r', '(', '`'])
        .map(|c| c.split('|').map(tokens).filter(|s| !s.is_empty()).collect())
        .collect();
    let head_in = |p: &Vec<String>, list: &[&str]| list.contains(&base_name(&p[0]).as_str());
    for pipes in chains.iter().filter(|p| p.len() > 1) {
        if pipes[..pipes.len() - 1].iter().any(|p| head_in(p, &["curl", "wget"])) && pipes[1..].iter().any(|p| head_in(p, &SHELLS)) {
            return deny("remote_download_to_shell", "download piped to shell");
        }
    }
    for seg in chains.iter().flatten() {
        let head = base_name(&seg[0]);
        let dd_device = head == "dd" && seg.iter().any(|t| t.starts_with("of=/dev/"));
        if ESCALATORS.contains(&head.as_str()) {
            return deny("privilege_escalation", &head);
        }
        if SYSTEM_DESTRUCTIVE.contains(&head.as_str()) || head.starts_with("mkfs") || dd_device {
            return deny("system_destructive_command", &head);
        }
    }
    for token in tokens(command) {
        let value = token.split_once('=').map_or("", |kv| kv.1);
        if let Some(c) = [token.as_str(), value].into_iter().find(|c| !c.is_empty() && is_sensitive(c, cwd)) {
            return deny("sensitive_path_access", c);
        }
    }
    if let Some(target) = destructive_targets(command).iter().find(|t| is_system_write(t, cwd)) {
        return deny("system_write_path", target);
    }
    let (cwd_norm, recursive) = (normalize_lexical(cwd), |t: &String| t == "--recursive" || (t.starts_with('-') && !t.starts_with("--") && t.contains(['r', 'R'])));
    for seg in chains.iter().flatten().filter(|s| base_name(&s[0]) == "rm" && s[1..].iter().any(recursive)) {
        if let Some(t) = seg[1..].iter().filter(|t| !t.starts_with('-')).find(|t| dangerous_rm_target(&resolve_against(t, cwd), &cwd_norm, roots)) {
            return deny("recursive_destructive_target", t);
        }
    }
    (scope == Some(ScopeEffect::Deny)).then(|| verdict(GuardEffect::Deny, "scope_expansion_ancestor", "target is an ancestor of the requested path"))
}

/// Layer-1 + Layer-2 evaluation. Hard `Deny` always wins; `Allow` is only
/// reachable for metachar-free literal read-only commands.
pub fn evaluate_command(command: &str, cwd: &str, granted_roots: &[&str], request_context: Option<&str>) -> GuardVerdict {
    let scope = evaluate_destructive_scope(command, cwd, request_context);
    if let Some(v) = hard_denial(command, cwd, granted_roots, scope) {
        return v;
    }
    let require = |code: &str, detail: &str| verdict(GuardEffect::RequireApproval, code, detail);
    if command.chars().count() > DEFAULT_MAX_COMMAND_CHARS {
        return require("oversized_command", "exceeds the 16 KiB command limit");
    }
    if let Some(rest) = command.trim_start().strip_prefix(DROPIN_PREFIX) {
        return require("dropin_prefix_spoofing", rest);
    }
    let toks = tokens(command);
    if let Some(t) = toks.iter().find(|t| is_unknown_path(t) || walk_symlinks(&resolve_against(t, cwd)).is_none()) {
        return require("unknown_path", t);
    }
    match scope {
        Some(ScopeEffect::RequireApproval(code)) => return require(code, "destructive scope guard"),
        Some(_) => return require("destructive_command_requires_approval", "destructive command"),
        None => {}
    }
    let first = toks.first().cloned().unwrap_or_default();
    if TREE_WALKERS.contains(&first.as_str()) {
        return require("tree_walker_command", &first);
    }
    if first.starts_with(['/', '.']) || first.contains(['/', '\\']) {
        return require("path_qualified_command", &first);
    }
    if command.contains(METACHARS) {
        return require("shell_metacharacter", command);
    }
    // `env` execs its operands, so it is only read-only without them.
    let env_exec = first == "env" && toks[1..].iter().any(|t| !t.starts_with('-'));
    if LITERAL_COMMANDS.contains(&first.as_str()) && !env_exec {
        return verdict(GuardEffect::Allow, "literal_allowlist", &first);
    }
    require("non_allowlisted_command", &first)
}

/// Appends `args` to `command` as shell-quoted words so the guard sees (and
/// the shell runs) exactly one composed line; unsafe Windows args are rejected.
pub fn compose_shell_command(command: &str, args: &[String]) -> Result<String, String> {
    let mut line = command.to_string();
    for arg in args {
        if cfg!(windows) && arg.contains(['"', '%', '!', '^', '&', '|', '<', '>', '\r', '\n', '\0']) {
            return Err("unsafe Windows shell argument".into());
        }
        line.push_str(&if cfg!(windows) { format!(" \"{arg}\"") } else { format!(" '{}'", arg.replace('\'', "'\\''")) });
    }
    Ok(line)
}

/// Extra inputs of a guarded shell call.
#[derive(Default)]
pub struct ShellGuardInput<'a> {
    pub args: &'a [String],
    pub request_context: Option<&'a str>,
    /// Set only after `verify_approval_attestation` succeeded for this call.
    pub approved: bool,
}

/// Guards the composed `command + args` line. `Deny` always fails; `RequireApproval`
/// fails unless the caller already verified an approval.
pub fn check_shell_command(grants: &[FolderGrant], cwd: &Path, command: &str, input: &ShellGuardInput) -> Result<String, String> {
    let line = compose_shell_command(command, input.args)?;
    let roots: Vec<String> = grants.iter().map(|g| g.path.to_string_lossy().into_owned()).collect();
    let v = evaluate_command(&line, &cwd.to_string_lossy(), &roots.iter().map(String::as_str).collect::<Vec<_>>(), input.request_context);
    match v.effect {
        GuardEffect::Deny => Err(v.reason),
        GuardEffect::RequireApproval if !input.approved => Err(v.reason),
        _ => Ok(line),
    }
}

/// Bound approval attestation carried by endpoint command requests.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointApprovalAttestation {
    pub grant_id: String,
    pub scope: String,
    pub command_sha256: String,
    pub cwd: String,
    pub expires_at_ms: u64,
    pub mac_hex: String,
}

/// Identity the attestation is bound to (all of it is covered by the MAC).
pub struct ApprovalContext<'a> {
    pub company_id: &'a str,
    pub device_id: &'a str,
    pub task_id: &'a str,
    pub token_hash_hex: &'a str,
    pub now_ms: u64,
}

/// Bounded replay cache: each `task_id` is single-use and `"once"` grants are
/// single-use across tasks. Entries expire with their attestation; a full cache fails closed.
#[derive(Default)]
pub struct ConsumedApprovals { seen: Mutex<HashMap<String, u64>> }

impl ConsumedApprovals {
    fn consume(&self, task_id: &str, a: &EndpointApprovalAttestation, now_ms: u64) -> bool {
        let Ok(mut seen) = self.seen.lock() else { return false };
        seen.retain(|_, expires| *expires > now_ms);
        let mut keys = vec![format!("task:{task_id}")];
        keys.extend((a.scope == "once").then(|| format!("grant:{}", a.grant_id)));
        if seen.len() + keys.len() > CONSUMED_CAP || keys.iter().any(|k| seen.contains_key(k)) {
            return false;
        }
        seen.extend(keys.into_iter().map(|k| (k, a.expires_at_ms)));
        true
    }
}

/// Verifies MAC (constant time, key = SHA-256 of `paperwork-approval-v1:<token_hash>`), expiry, the
/// 300 s TTL bound, command hash, canonical cwd and single-use. The replay cache is consumed last
/// so rejected input never burns a grant. Signed message (shared with the TS M1-A signer):
/// `v1|company|device|task|command_sha256|canonical_cwd|grant_id|scope|expires_at_ms`.
pub fn verify_approval_attestation(
    a: &EndpointApprovalAttestation, ctx: &ApprovalContext, command: &str, cwd: &str, consumed: &ConsumedApprovals,
) -> Result<(), String> {
    let hex = &a.mac_hex;
    let mac = (hex.len() & 1 == 0 && hex.is_ascii()).then(|| (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok()).collect::<Option<Vec<u8>>>()).flatten();
    let key = hmac::Key::new(hmac::HMAC_SHA256, digest::digest(&digest::SHA256, format!("paperwork-approval-v1:{}", ctx.token_hash_hex).as_bytes()).as_ref());
    let message = format!("v1|{}|{}|{}|{}|{}|{}|{}|{}", ctx.company_id, ctx.device_id, ctx.task_id, a.command_sha256, a.cwd, a.grant_id, a.scope, a.expires_at_ms);
    hmac::verify(&key, message.as_bytes(), &mac.ok_or("attestation mac is not valid hex")?).map_err(|_| "attestation mac mismatch")?;
    if ctx.now_ms >= a.expires_at_ms {
        return Err("attestation expired".into());
    }
    if a.expires_at_ms - ctx.now_ms > TTL_MAX_MS {
        return Err("attestation ttl exceeds 300s bound".into());
    }
    if a.command_sha256 != sha256_hex(command) || a.cwd != normalize_lexical(cwd) {
        return Err("attestation command or cwd mismatch".into());
    }
    consumed.consume(ctx.task_id, a, ctx.now_ms).then_some(()).ok_or_else(|| "attestation replay rejected".into())
}

/// `RequireApproval` upgrades to `Allow` on a valid attestation; a hard `Deny`
/// (and any `Allow`) is returned untouched.
pub fn apply_approval_attestation(
    v: GuardVerdict, a: Option<&EndpointApprovalAttestation>, ctx: &ApprovalContext, command: &str, cwd: &str, consumed: &ConsumedApprovals,
) -> GuardVerdict {
    match a {
        Some(a) if v.effect == GuardEffect::RequireApproval && verify_approval_attestation(a, ctx, command, cwd, consumed).is_ok() => verdict(GuardEffect::Allow, "approval_attestation", &a.grant_id),
        _ => v,
    }
}
