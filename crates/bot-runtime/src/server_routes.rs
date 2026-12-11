// Portions adapted from get-bb/bb (apps/host-daemon/src/server-routes.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! Multi-route failover: learned routes plus the anchor URL are probed with a
//! staggered head start, and the first-ranked answering route wins. Binary and
//! attachment downloads are pinned to HTTPS even when the active route is LAN HTTP.

use crate::http_transport::http_request_json;
use crate::tls::TlsConfig;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

pub const ROUTE_HEAD_START_MS: u64 = 500;
pub const ROUTE_PROBE_TIMEOUT_MS: u64 = 2_000;

/// One learned route as reported by the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerRoute {
    pub provider_id: String,
    pub kind: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
}

/// On-disk learned-route snapshot (`server-routes.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PersistedRoutes {
    pub anchor_url: String,
    pub server_id: String,
    pub routes: Vec<ServerRoute>,
}

/// A resolved request target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteTarget {
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub route: Option<ServerRoute>,
}

/// Probe result: `None` = unanswered, `Some(server_id)` = healthy (`serverId` may be absent).
pub type ProbeFn = Arc<dyn Fn(&RouteTarget) -> Option<Option<String>> + Send + Sync>;

fn route_key(url: &str) -> String {
    url.trim_end_matches('/').to_ascii_lowercase()
}

/// Default probe: `GET /health` expecting `{"ok":true,"serverId"?:...}`.
pub fn default_probe(target: &RouteTarget) -> Option<Option<String>> {
    let bearer = target.headers.get("authorization").and_then(|v| v.strip_prefix("Bearer "));
    let timeout = Duration::from_millis(ROUTE_PROBE_TIMEOUT_MS);
    let (status, body) =
        http_request_json(&target.url, "GET", "/health", bearer, None, timeout, &TlsConfig::from_env()).ok()?;
    let health: serde_json::Value = serde_json::from_str(&body).ok()?;
    if status != 200 || health["ok"] != true {
        return None;
    }
    Some(health["serverId"].as_str().map(str::to_string))
}

pub struct ServerRouteResolver {
    anchor: RouteTarget,
    server_id: Option<String>,
    learned: Vec<ServerRoute>,
    active_key: String,
    probe: ProbeFn,
}

impl ServerRouteResolver {
    pub fn new(anchor_url: &str, anchor_headers: BTreeMap<String, String>, persisted: Option<PersistedRoutes>) -> Self {
        let anchor = RouteTarget { url: anchor_url.to_string(), headers: anchor_headers, route: None };
        let matching = persisted.filter(|p| route_key(&p.anchor_url) == route_key(anchor_url));
        Self {
            active_key: route_key(anchor_url),
            server_id: matching.as_ref().map(|p| p.server_id.clone()),
            learned: matching.map_or_else(Vec::new, |p| p.routes),
            anchor,
            probe: Arc::new(default_probe),
        }
    }

    /// Replaces the health probe (tests, custom transports).
    pub fn with_probe(mut self, probe: ProbeFn) -> Self {
        self.probe = probe;
        self
    }

    /// Learned routes first (anchor-equal routes merge anchor headers), anchor last.
    pub fn candidates(&self) -> Vec<RouteTarget> {
        let anchor_key = route_key(&self.anchor.url);
        let mut out: Vec<RouteTarget> = Vec::new();
        for route in &self.learned {
            let key = route_key(&route.url);
            if out.iter().any(|c| route_key(&c.url) == key) {
                continue;
            }
            let mut headers = if key == anchor_key { self.anchor.headers.clone() } else { BTreeMap::new() };
            headers.extend(route.headers.clone());
            out.push(RouteTarget { url: route.url.clone(), headers, route: Some(route.clone()) });
        }
        if !out.iter().any(|c| route_key(&c.url) == anchor_key) {
            out.push(self.anchor.clone());
        }
        out
    }

    pub fn active(&self) -> RouteTarget {
        let all = self.candidates();
        all.iter().find(|c| route_key(&c.url) == self.active_key).cloned().unwrap_or_else(|| self.anchor.clone())
    }

    /// Records the server's route list; returns `true` when a persist is needed.
    pub fn learn(&mut self, server_id: &str, routes: Vec<ServerRoute>) -> bool {
        let id_changed = self.server_id.as_deref() != Some(server_id);
        let changed = self.learned != routes;
        self.server_id = Some(server_id.to_string());
        self.learned = routes;
        changed || (id_changed && !self.learned.is_empty())
    }

    pub fn snapshot(&self) -> Option<PersistedRoutes> {
        Some(PersistedRoutes {
            anchor_url: self.anchor.url.clone(),
            server_id: self.server_id.clone()?,
            routes: self.learned.clone(),
        })
    }

    /// Probes all candidates and activates the best answering one (staggered by rank).
    pub fn select(&mut self) -> RouteTarget {
        let candidates = self.candidates();
        if candidates.len() > 1 {
            if let Some(rank) = self.race(&candidates) {
                self.active_key = route_key(&candidates[rank].url);
            }
        } else if let Some(only) = candidates.first() {
            self.active_key = route_key(&only.url);
        }
        self.active()
    }

    /// HTTPS-only target for binary/attachment downloads: the active route when
    /// encrypted, else the first encrypted candidate, else `None`.
    pub fn guarded_download_target(&self) -> Option<RouteTarget> {
        let is_https = |t: &RouteTarget| t.url.to_ascii_lowercase().starts_with("https://");
        let active = self.active();
        if is_https(&active) {
            return Some(active);
        }
        self.candidates().into_iter().find(is_https)
    }

    fn race(&self, candidates: &[RouteTarget]) -> Option<usize> {
        let (tx, rx) = mpsc::channel();
        for (rank, target) in candidates.iter().cloned().enumerate() {
            let (tx, probe, expected) = (tx.clone(), Arc::clone(&self.probe), self.server_id.clone());
            std::thread::spawn(move || {
                let ok = match probe(&target) {
                    Some(id) => expected.is_none() || id == expected,
                    None => false,
                };
                let _ = tx.send((rank, ok));
            });
        }
        drop(tx);
        let started = Instant::now();
        let head_start = |rank: usize| Duration::from_millis(rank as u64 * ROUTE_HEAD_START_MS);
        let overall = Duration::from_millis(ROUTE_PROBE_TIMEOUT_MS + 1_000);
        let mut best: Option<usize> = None;
        loop {
            let wait = match best {
                Some(rank) => head_start(rank).saturating_sub(started.elapsed()),
                None => overall.saturating_sub(started.elapsed()),
            };
            match rx.recv_timeout(wait) {
                Ok((rank, true)) => {
                    if started.elapsed() >= head_start(rank) {
                        return Some(rank);
                    }
                    best = Some(best.map_or(rank, |b| b.min(rank)));
                }
                Ok((_, false)) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    // Every probe reported: honor the winner's remaining head start.
                    let rank = best?;
                    std::thread::sleep(head_start(rank).saturating_sub(started.elapsed()));
                    return best;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => return best,
            }
        }
    }
}

/// Reads persisted routes; unreadable or malformed files yield `None`.
pub fn read_persisted_routes(path: &Path) -> Option<PersistedRoutes> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// Atomically persists routes (`0600`); an empty route list removes the file.
pub fn persist_routes(path: &Path, routes: &PersistedRoutes) -> Result<(), String> {
    if routes.routes.is_empty() {
        return match fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("remove routes failed: {e}")),
            _ => Ok(()),
        };
    }
    let body = serde_json::to_vec_pretty(routes).map_err(|e| e.to_string())?;
    crate::protocol_self_update::write_file_atomic(path, &body, 0o600)
}
