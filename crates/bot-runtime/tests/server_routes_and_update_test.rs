// Portions adapted from get-bb/bb (apps/host-daemon/src/server-routes.ts, protocol-self-update.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! Multi-route failover, HTTPS download guard, route persistence, and signed self-update checks.
use paperwork_bot_runtime::protocol_self_update::*;
use paperwork_bot_runtime::server_routes::*;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

const ANCHOR: &str = "https://anchor.example";
const LAN: &str = "http://192.168.1.10:3100";
const RELAY: &str = "https://relay.example";

fn route(kind: &str, url: &str) -> ServerRoute {
    ServerRoute { provider_id: format!("p-{kind}"), kind: kind.into(), url: url.into(), headers: BTreeMap::new() }
}

/// Resolver whose probe answers (with `server_id`) only for URLs in `healthy`.
fn resolver(healthy: &'static [&'static str], routes: Vec<ServerRoute>) -> ServerRouteResolver {
    let mut r = ServerRouteResolver::new(ANCHOR, BTreeMap::new(), None).with_probe(Arc::new(move |t: &RouteTarget| {
        healthy.contains(&t.url.as_str()).then(|| Some("srv-1".to_string()))
    }));
    r.learn("srv-1", routes);
    r
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("pw-w17b-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn constants_match_upstream() {
    assert_eq!((ROUTE_HEAD_START_MS, ROUTE_PROBE_TIMEOUT_MS), (500, 2_000));
    assert_eq!((SELF_UPDATE_INITIAL_RETRY_DELAY_MS, SELF_UPDATE_MAX_RETRY_DELAY_MS), (5_000, 300_000));
}

#[test]
fn highest_ranked_answering_route_wins_and_failover_reaches_anchor() {
    let routes = vec![route("local-network", LAN), route("relay", RELAY)];
    let mut both = resolver(&[LAN, RELAY, ANCHOR], routes.clone());
    assert_eq!(both.select().url, LAN, "rank 0 answers first and wins immediately");

    let mut relay_only = resolver(&[RELAY, ANCHOR], routes.clone());
    let started = Instant::now();
    assert_eq!(relay_only.select().url, RELAY, "LAN down: relay (rank 1) wins after its head start");
    assert!(started.elapsed() >= Duration::from_millis(ROUTE_HEAD_START_MS - 50));

    let mut anchor_only = resolver(&[ANCHOR], routes.clone());
    assert_eq!(anchor_only.select().url, ANCHOR);
    assert_eq!(anchor_only.active().url, ANCHOR);

    let mut none = resolver(&[], routes);
    assert_eq!(none.select().url, ANCHOR, "no route answered: keep the current (anchor) route");
}

#[test]
fn route_answering_as_a_different_server_is_ignored() {
    let mut r = ServerRouteResolver::new(ANCHOR, BTreeMap::new(), None).with_probe(Arc::new(|t: &RouteTarget| {
        Some(Some(if t.url == LAN { "impostor" } else { "srv-1" }.to_string()))
    }));
    r.learn("srv-1", vec![route("local-network", LAN)]);
    assert_eq!(r.select().url, ANCHOR);
}

#[test]
fn downloads_are_pinned_to_https_even_when_active_route_is_lan_http() {
    let mut r = resolver(&[LAN, ANCHOR], vec![route("local-network", LAN)]);
    assert_eq!(r.select().url, LAN, "active route is plaintext LAN");
    assert_eq!(r.guarded_download_target().expect("https fallback").url, ANCHOR);

    let http_only = ServerRouteResolver::new("http://192.168.1.10:3100", BTreeMap::new(), None);
    assert!(http_only.guarded_download_target().is_none(), "no HTTPS route: downloads are refused");
}

#[test]
fn persisted_routes_roundtrip_and_empty_list_removes_file() {
    let dir = temp_dir("routes");
    let path = dir.join("server-routes.json");
    let mut r = resolver(&[], vec![]);
    assert!(r.learn("srv-1", vec![route("relay", RELAY)]), "changed routes request a persist");
    assert!(!r.learn("srv-1", vec![route("relay", RELAY)]), "identical routes do not");
    let snapshot = r.snapshot().unwrap();
    persist_routes(&path, &snapshot).unwrap();
    assert_eq!(read_persisted_routes(&path), Some(snapshot.clone()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let restored = ServerRouteResolver::new(ANCHOR, BTreeMap::new(), read_persisted_routes(&path));
    assert_eq!(restored.candidates().len(), 2, "persisted relay + anchor");
    let other = ServerRouteResolver::new("https://other.example", BTreeMap::new(), read_persisted_routes(&path));
    assert_eq!(other.candidates().len(), 1, "routes for a different anchor are discarded");
    persist_routes(&path, &PersistedRoutes { routes: vec![], ..snapshot }).unwrap();
    assert!(!path.exists());
    std::fs::write(&path, "{not json").unwrap();
    assert!(read_persisted_routes(&path).is_none());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn matching_digest_installs_and_tampered_bytes_never_overwrite_target() {
    let dir = temp_dir("install");
    let target = dir.join("paperwork-bot");
    std::fs::write(&target, b"old-binary").unwrap();
    let good = b"new-binary-bytes";
    let digest = sha256_hex_bytes(good);
    assert_eq!(digest.len(), 64);

    let tampered = b"new-binary-bytez";
    let err = install_verified_binary(tampered, &digest, &target).unwrap_err();
    assert!(err.contains("mismatch"), "{err}");
    assert_eq!(std::fs::read(&target).unwrap(), b"old-binary", "0 target overwrite on bad digest");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no staged files left behind");
    for bad in ["", "ABCDEF", &digest.to_uppercase(), &digest[..63]] {
        assert!(install_verified_binary(good, bad, &target).is_err(), "malformed digest {bad:?} fails closed");
    }
    assert_eq!(std::fs::read(&target).unwrap(), b"old-binary");

    install_verified_binary(good, &digest, &target).expect("matching digest installs");
    assert_eq!(std::fs::read(&target).unwrap(), good);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "backup and staging files cleaned up");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o755);
    }
    assert!(parse_digest_header(None).is_err());
    assert_eq!(parse_digest_header(Some(&digest)).unwrap(), digest);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn backoff_doubles_from_5s_and_caps_at_300s() {
    let delays: Vec<u64> = (1..=8).map(backoff_delay_ms).collect();
    assert_eq!(delays, vec![5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    assert_eq!(backoff_delay_ms(u32::MAX), 300_000);
}

#[test]
fn attempt_ledger_enforces_backoff_force_and_protocol_scope() {
    let first = match plan_attempt(None, 7, 1_000, false) {
        AttemptPlan::Proceed(a) => a,
        other => panic!("first attempt must proceed: {other:?}"),
    };
    assert_eq!((first.attempt_count, first.protocol_version), (1, 7));
    assert_eq!(plan_attempt(Some(first), 7, 3_000, false), AttemptPlan::BackingOff { retry_at_ms: 6_000 });
    let AttemptPlan::Proceed(second) = plan_attempt(Some(first), 7, 6_000, false) else { panic!("window elapsed") };
    assert_eq!(second.attempt_count, 2);
    let AttemptPlan::Proceed(forced) = plan_attempt(Some(second), 7, 6_001, true) else { panic!("force bypasses") };
    assert_eq!(forced.attempt_count, 1);
    let AttemptPlan::Proceed(next_protocol) = plan_attempt(Some(second), 8, 6_001, false) else { panic!("new protocol") };
    assert_eq!(next_protocol.attempt_count, 1);
    assert!(should_update(1, 2) && !should_update(2, 2) && !should_update(3, 2));

    let dir = temp_dir("ledger");
    let path = dir.join("update-attempt.json");
    write_attempt(&path, &second).unwrap();
    assert_eq!(read_attempt(&path), Some(second));
    std::fs::write(&path, r#"{"attemptedAtMs":1,"attemptCount":0,"protocolVersion":1}"#).unwrap();
    assert!(read_attempt(&path).is_none(), "zero attempt count is rejected");
    let _ = std::fs::remove_dir_all(dir);
}
