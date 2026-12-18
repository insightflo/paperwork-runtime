use paperwork_bot_runtime::shadow_checkpoint::{refuse_reason, ShadowCheckpointManager};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU64, Ordering};

fn temp_dir(label: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "pw-shadow-checkpoint-{}-{}-{}",
        label,
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn user_git(cwd: &Path, args: &[&str]) -> Output {
    let mut cmd = Command::new("git");
    for (key, _) in std::env::vars() {
        if key.starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    cmd.current_dir(cwd).args(args);
    cmd.output().expect("run user git")
}

fn user_git_ok(cwd: &Path, args: &[&str]) -> Output {
    let output = user_git(cwd, args);
    assert!(
        output.status.success(),
        "user git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn user_status(cwd: &Path) -> Vec<u8> {
    user_git_ok(cwd, &["status", "--porcelain"]).stdout
}

fn initialize_user_repo(cwd: &Path) {
    user_git_ok(cwd, &["init", "-q"]);
    user_git_ok(cwd, &["config", "user.name", "Checkpoint Test"]);
    user_git_ok(cwd, &["config", "user.email", "checkpoint@example.com"]);
    user_git_ok(cwd, &["config", "commit.gpgsign", "false"]);
    fs::write(cwd.join("tracked.txt"), "initial\n").unwrap();
    fs::write(cwd.join("deleted.txt"), "delete me\n").unwrap();
    user_git_ok(cwd, &["add", "tracked.txt", "deleted.txt"]);
    user_git_ok(cwd, &["commit", "-qm", "initial"]);
}

#[test]
fn refuse_reason_rejects_root_home_files_and_missing_dirs() {
    assert!(refuse_reason(Path::new("/")).is_some());
    if let Some(home) = std::env::var_os("HOME") {
        assert!(refuse_reason(&PathBuf::from(home)).is_some());
    }

    let dir = temp_dir("refuse");
    let file = dir.join("plain-file");
    fs::write(&file, "not a directory").unwrap();
    assert!(refuse_reason(&file).is_some());
    assert!(refuse_reason(&dir.join("missing")).is_some());
    assert!(refuse_reason(&dir).is_none());
}

#[test]
fn snapshot_and_diff_are_isolated_from_the_users_git_repository() {
    let workspace = temp_dir("workspace");
    let state_dir = temp_dir("state");
    initialize_user_repo(&workspace);

    let head_before = fs::read(workspace.join(".git/HEAD")).unwrap();
    let status_before = user_status(&workspace);
    let index_before = fs::read(workspace.join(".git/index")).unwrap();

    let manager = ShadowCheckpointManager::new(state_dir.clone());
    let snapshot = manager
        .snapshot("bot-1", &workspace, "turn 1")
        .expect("create shadow snapshot");

    assert!(snapshot.commit_hash.len() >= 40);
    assert!(snapshot
        .commit_hash
        .bytes()
        .all(|byte| byte.is_ascii_hexdigit()));
    assert_eq!(
        snapshot.shadow_dir.parent().unwrap(),
        state_dir.join("checkpoints").join("bot-1")
    );
    assert_eq!(
        snapshot
            .shadow_dir
            .file_name()
            .unwrap()
            .to_string_lossy()
            .len(),
        16
    );
    assert!(snapshot.shadow_dir.join("HEAD").is_file());
    assert_eq!(fs::read(workspace.join(".git/HEAD")).unwrap(), head_before);
    assert_eq!(user_status(&workspace), status_before);
    assert_eq!(
        fs::read(workspace.join(".git/index")).unwrap(),
        index_before
    );
    assert!(!workspace.join(".git/index.lock").exists());
    assert!(manager
        .diff_since("bot-1", &workspace, &snapshot.commit_hash)
        .expect("empty diff")
        .is_empty());

    fs::write(workspace.join("tracked.txt"), "changed\n").unwrap();
    fs::write(workspace.join("added.txt"), "new\n").unwrap();
    fs::create_dir_all(workspace.join("nested dir")).unwrap();
    fs::write(
        workspace.join("nested dir/file with space.txt"),
        "new nested\n",
    )
    .unwrap();
    fs::remove_file(workspace.join("deleted.txt")).unwrap();
    fs::create_dir_all(workspace.join("node_modules/pkg")).unwrap();
    fs::write(workspace.join("node_modules/pkg/index.js"), "ignored\n").unwrap();
    fs::create_dir_all(workspace.join("target/debug")).unwrap();
    fs::write(workspace.join("target/debug/build.bin"), "ignored\n").unwrap();
    fs::write(
        workspace.join(".git/shadow-marker"),
        "must not be checkpointed\n",
    )
    .unwrap();

    let status_before_diff = user_status(&workspace);
    let index_before_diff = fs::read(workspace.join(".git/index")).unwrap();
    let changed = manager
        .diff_since("bot-1", &workspace, &snapshot.commit_hash)
        .expect("diff since snapshot");
    let actual: Vec<(String, String)> = changed
        .iter()
        .map(|file| (file.status.clone(), file.path.clone()))
        .collect();

    assert_eq!(
        actual,
        vec![
            ("A".to_string(), "added.txt".to_string()),
            ("D".to_string(), "deleted.txt".to_string()),
            (
                "A".to_string(),
                "nested dir/file with space.txt".to_string()
            ),
            ("M".to_string(), "tracked.txt".to_string()),
        ]
    );
    assert!(!actual.iter().any(|(_, path)| path.starts_with(".git/")));
    assert!(!actual
        .iter()
        .any(|(_, path)| path.starts_with("node_modules/")));
    assert!(!actual.iter().any(|(_, path)| path.starts_with("target/")));
    assert_eq!(fs::read(workspace.join(".git/HEAD")).unwrap(), head_before);
    assert_eq!(user_status(&workspace), status_before_diff);
    assert_eq!(
        fs::read(workspace.join(".git/index")).unwrap(),
        index_before_diff
    );
    assert!(!workspace.join(".git/index.lock").exists());
}
