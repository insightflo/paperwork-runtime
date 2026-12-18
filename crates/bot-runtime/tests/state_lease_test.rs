use paperwork_bot_runtime::state_lease::{acquire_state_dir_lease, LeaseError};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

fn temp_dir(label: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "pw-state-lease-{}-{}-{}",
        label,
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn lease_json(state_dir: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(state_dir.join("daemon.lease.json")).unwrap()).unwrap()
}

fn write_lease_record(state_dir: &Path, pid: u32, hostname: &str, bot_id: &str) {
    let record = json!({
        "pid": pid,
        "started_at_unix_ms": 1,
        "hostname": hostname,
        "bot_id": bot_id,
    });
    fs::write(
        state_dir.join("daemon.lease.json"),
        serde_json::to_vec(&record).unwrap(),
    )
    .unwrap();
}

#[test]
fn acquire_reports_concurrent_holder_and_drop_releases() {
    let state_dir = temp_dir("acquire");
    let lease = acquire_state_dir_lease(&state_dir, "bot-main").expect("acquire lease");
    let lease_path = lease.path().to_path_buf();

    assert_eq!(lease.pid(), std::process::id());
    assert_eq!(lease.path(), state_dir.join("daemon.lease.json"));
    let record = lease_json(&state_dir);
    assert_eq!(record["pid"], lease.pid());
    assert_eq!(record["bot_id"], "bot-main");
    assert!(!record["hostname"].as_str().unwrap().is_empty());
    assert!(record["started_at_unix_ms"].as_u64().unwrap() > 0);

    match acquire_state_dir_lease(&state_dir, "bot-other") {
        Err(LeaseError::AlreadyHeld {
            pid,
            hostname,
            bot_id,
        }) => {
            assert_eq!(pid, lease.pid());
            assert_eq!(hostname, record["hostname"].as_str().unwrap());
            assert_eq!(bot_id, "bot-main");
        }
        other => panic!("expected AlreadyHeld, got {other:?}"),
    }

    drop(lease);
    assert!(!lease_path.exists(), "drop must remove its own lease");
    let replacement =
        acquire_state_dir_lease(&state_dir, "bot-next").expect("reacquire after drop");
    assert_eq!(replacement.pid(), std::process::id());
}

#[test]
fn simultaneous_acquires_produce_one_holder_and_already_held_errors() {
    let state_dir = temp_dir("racing");
    let workers = 8;
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(workers));
    let handles: Vec<_> = (0..workers)
        .map(|_| {
            let dir = state_dir.clone();
            let barrier = std::sync::Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                acquire_state_dir_lease(&dir, "bot-racer")
            })
        })
        .collect();

    let results: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().expect("worker panicked"))
        .collect();
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    for result in &results {
        if let Err(error) = result {
            assert!(
                matches!(error, LeaseError::AlreadyHeld { .. }),
                "racing loser must be AlreadyHeld, got {error:?}"
            );
        }
    }
}

#[test]
fn dead_pid_stale_lease_is_recovered() {
    let state_dir = temp_dir("stale-pid");
    let initial = acquire_state_dir_lease(&state_dir, "bot-main").expect("acquire initial lease");
    let hostname = lease_json(&state_dir)["hostname"]
        .as_str()
        .unwrap()
        .to_string();
    drop(initial);

    write_lease_record(&state_dir, 99_999_999, &hostname, "dead-bot");
    let recovered =
        acquire_state_dir_lease(&state_dir, "bot-recovered").expect("recover stale lease");
    assert_eq!(recovered.pid(), std::process::id());
    let record = lease_json(&state_dir);
    assert_eq!(record["pid"], std::process::id());
    assert_eq!(record["bot_id"], "bot-recovered");
}

#[test]
fn corrupt_lease_is_recovered_and_drop_never_removes_a_replacement() {
    let state_dir = temp_dir("corrupt");
    fs::write(state_dir.join("daemon.lease.json"), b"not json").unwrap();
    let lease = acquire_state_dir_lease(&state_dir, "bot-main").expect("recover corrupt lease");
    let hostname = lease_json(&state_dir)["hostname"]
        .as_str()
        .unwrap()
        .to_string();
    let lease_path = lease.path().to_path_buf();

    write_lease_record(&state_dir, 99_999_999, &hostname, "replacement-bot");
    drop(lease);
    assert!(
        lease_path.exists(),
        "drop must not remove a lease owned by another pid"
    );
    assert_eq!(lease_json(&state_dir)["bot_id"], "replacement-bot");

    let recovered =
        acquire_state_dir_lease(&state_dir, "bot-final").expect("recover dead replacement");
    assert_eq!(recovered.pid(), std::process::id());
}
