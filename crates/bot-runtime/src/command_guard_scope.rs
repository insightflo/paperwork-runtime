// Portions adapted from facebookincubator/muse-gadget-sdk (linux/examples/command_guard/scope.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Layer-2 fail-closed destructive scope guard plus the lexical/symlink path
//! helpers shared with the Layer-1 command guard.
//!
//! A destructive command must carry a non-empty `request_context` naming the
//! paths the user actually asked to touch; strict ancestors of a requested path
//! are hard-denied and anything outside the request requires approval.

use std::path::PathBuf;

/// Layer-2 verdict: `Allow` (every target named in the request), `Deny`
/// (a target is a strict ancestor of a requested path), or `RequireApproval`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeEffect { Allow, Deny, RequireApproval(&'static str) }

const DESTRUCTIVE_COMMANDS: [&str; 6] = ["rm", "mv", "rmdir", "del", "remove-item", "truncate"];
const SYMLINK_LIMIT: u32 = 40;

/// Whitespace tokens with surrounding shell quotes removed (composed `args`
/// arrive single-quoted, so quotes must never hide a path from the guard).
pub fn tokens(command: &str) -> Vec<String> {
    command.split_whitespace().map(|t| t.trim_matches(['\'', '"']).to_string()).collect()
}

pub fn home_dir() -> String {
    std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_else(|_| "/".into())
}

/// Paths a destructive command would modify (empty when not destructive).
pub fn destructive_targets(command: &str) -> Vec<String> {
    let toks = tokens(command);
    let mut targets = Vec::new();
    for (i, t) in toks.iter().enumerate() {
        if t == ">" || t == ">>" {
            targets.extend(toks.get(i + 1).cloned());
        } else if t.starts_with('>') {
            targets.push(t.trim_start_matches('>').to_string());
        }
    }
    let head = toks.first().map(|t| t.to_ascii_lowercase()).unwrap_or_default();
    if DESTRUCTIVE_COMMANDS.contains(&head.as_str()) {
        targets.extend(toks[1..].iter().filter(|t| !t.starts_with('-') && !t.starts_with('>')).cloned());
    } else if head == "find" && toks.iter().any(|t| t == "-delete") {
        targets.extend(toks[1..].iter().take_while(|t| !t.starts_with(['-', '(', '!'])).cloned());
    }
    targets.retain(|t| !t.is_empty());
    targets
}

fn expand_home(path: &str) -> String {
    let home = home_dir();
    if matches!(path, "~" | "$HOME" | "${HOME}") {
        return home;
    }
    ["~/", "$HOME/", "${HOME}/"].iter().find_map(|p| path.strip_prefix(p).map(|rest| format!("{home}/{rest}"))).unwrap_or_else(|| path.to_string())
}

/// Lexically normalizes `path` after `~`/`$HOME` expansion: resolves `.`/`..`,
/// collapses duplicate separators and strips a trailing one (no symlink follow).
pub fn normalize_lexical(path: &str) -> String {
    let expanded = expand_home(path).replace('\\', "/");
    let mut out: Vec<&str> = Vec::new();
    for seg in expanded.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if seg == ".." { out.pop(); } else { out.push(seg); }
    }
    match (expanded.starts_with('/'), out.is_empty()) {
        (true, true) => "/".into(),
        (true, false) => format!("/{}", out.join("/")),
        (false, true) => ".".into(),
        (false, false) => out.join("/"),
    }
}

/// Resolves `path` against `cwd` (`$PWD` means the command cwd) and normalizes it.
pub fn resolve_against(path: &str, cwd: &str) -> String {
    let expanded = expand_home(&path.replace("${PWD}", cwd).replace("$PWD", cwd)).replace('\\', "/");
    if expanded.starts_with('/') {
        return normalize_lexical(&expanded);
    }
    normalize_lexical(&format!("{}/{expanded}", cwd.replace('\\', "/")))
}

/// Component-wise symlink resolution under the kernel's 40-link limit.
/// Returns `None` when the limit is exceeded (a loop or pathological chain).
pub fn walk_symlinks(path: &str) -> Option<String> {
    let mut pending: Vec<String> = path.split('/').rev().map(str::to_string).collect();
    let mut cur = PathBuf::from(if path.starts_with('/') { "/" } else { "" });
    let mut links = 0;
    while let Some(seg) = pending.pop() {
        match seg.as_str() {
            "" | "." => continue,
            ".." => { cur.pop(); continue; }
            _ => cur.push(&seg),
        }
        if let Ok(target) = std::fs::read_link(&cur) {
            links += 1;
            if links > SYMLINK_LIMIT {
                return None;
            }
            cur.pop();
            let target = target.to_string_lossy().replace('\\', "/");
            if target.starts_with('/') {
                cur = PathBuf::from("/");
            }
            pending.extend(target.split('/').rev().map(str::to_string));
        }
    }
    Some(cur.to_string_lossy().replace('\\', "/"))
}

pub fn is_strict_ancestor(ancestor: &str, path: &str) -> bool {
    path != ancestor && path.starts_with(&format!("{}/", ancestor.trim_end_matches('/')))
}

/// Shell-glob match where `*`/`?`/`[..]` never cross a `/` (segment-wise).
pub fn glob_match_path(pattern: &str, candidate: &str) -> bool {
    let (p, c): (Vec<&str>, Vec<&str>) = (pattern.split('/').collect(), candidate.split('/').collect());
    p.len() == c.len() && p.iter().zip(&c).all(|(p, c)| glob_segment(p.as_bytes(), c.as_bytes()))
}

fn glob_segment(p: &[u8], t: &[u8]) -> bool {
    let one = |pi: usize| match p[pi] {
        b'?' => Some(pi + 1),
        b'[' => p[pi..].iter().position(|&c| c == b']').map(|e| pi + e + 1),
        _ => None,
    };
    let (mut pi, mut ti, mut star, mut mark) = (0, 0, None, 0);
    while ti < t.len() {
        if pi < p.len() && p[pi] == b'*' {
            (star, mark, pi) = (Some(pi), ti, pi + 1);
        } else if let Some(next) = (pi < p.len()).then(|| one(pi)).flatten() {
            (pi, ti) = (next, ti + 1);
        } else if pi < p.len() && p[pi] == t[ti] {
            (pi, ti) = (pi + 1, ti + 1);
        } else if let Some(s) = star {
            (pi, mark, ti) = (s + 1, mark + 1, mark + 1);
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == b'*')
}

fn requested_paths(context: &str) -> Vec<String> {
    tokens(context)
        .iter()
        .filter(|t| t.starts_with(['/', '~', '$']))
        .map(|t| normalize_lexical(t.trim_end_matches([',', ';', '.'])))
        .collect()
}

/// Evaluates the destructive scope layer; `None` for non-destructive commands
/// so Layer 1 proceeds with its own checks.
pub fn evaluate_destructive_scope(command: &str, cwd: &str, request_context: Option<&str>) -> Option<ScopeEffect> {
    let targets = destructive_targets(command);
    if targets.is_empty() {
        return None;
    }
    let requested = requested_paths(request_context.unwrap_or(""));
    if requested.is_empty() {
        return Some(ScopeEffect::RequireApproval("destructive_action_without_request_context"));
    }
    let mut effect = ScopeEffect::Allow;
    for raw in targets {
        let target = resolve_against(&raw, cwd);
        if requested.iter().any(|r| is_strict_ancestor(&target, r)) {
            return Some(ScopeEffect::Deny);
        }
        if !requested.iter().any(|r| *r == target || is_strict_ancestor(r, &target)) {
            effect = ScopeEffect::RequireApproval("scope_target_outside_request");
        }
    }
    Some(effect)
}
