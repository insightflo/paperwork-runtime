use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

#[derive(Debug)]
pub struct ShadowCheckpointManager {
    state_dir: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointSnapshot {
    pub commit_hash: String,
    pub shadow_dir: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangedFile {
    pub status: String,
    pub path: String,
}

impl ShadowCheckpointManager {
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir }
    }

    pub fn snapshot(
        &self,
        bot_id: &str,
        cwd: &Path,
        label: &str,
    ) -> Result<CheckpointSnapshot, String> {
        let canonical = checked_cwd(cwd)?;
        validate_bot_id(bot_id)?;
        let shadow_dir = self.shadow_dir_for(bot_id, &canonical);
        ensure_shadow_repo(&shadow_dir, &canonical)?;

        run_git(&shadow_dir, &canonical, &["add", "-A"])?;
        run_git(
            &shadow_dir,
            &canonical,
            &["commit", "--allow-empty", "-m", label],
        )?;
        let output = run_git(&shadow_dir, &canonical, &["rev-parse", "HEAD"])?;
        let commit_hash = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if commit_hash.is_empty() {
            return Err("git rev-parse returned an empty commit hash".into());
        }
        Ok(CheckpointSnapshot {
            commit_hash,
            shadow_dir,
        })
    }

    pub fn diff_since(
        &self,
        bot_id: &str,
        cwd: &Path,
        from_hash: &str,
    ) -> Result<Vec<ChangedFile>, String> {
        let canonical = checked_cwd(cwd)?;
        validate_bot_id(bot_id)?;
        validate_hash(from_hash)?;
        let shadow_dir = self.shadow_dir_for(bot_id, &canonical);
        if !shadow_dir.join("HEAD").is_file() {
            return Err("shadow repository is not initialized".into());
        }

        run_git(&shadow_dir, &canonical, &["add", "-A"])?;
        let output = run_git(
            &shadow_dir,
            &canonical,
            &[
                "diff",
                "--cached",
                "--name-status",
                "-z",
                "--no-renames",
                from_hash,
            ],
        )?;
        parse_name_status_z(&output.stdout)
    }

    fn shadow_dir_for(&self, bot_id: &str, canonical_cwd: &Path) -> PathBuf {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let digest = Sha256::digest(canonical_cwd.as_os_str().as_encoded_bytes());
        let mut key = String::with_capacity(16);
        for byte in &digest[..8] {
            key.push(HEX[(byte >> 4) as usize] as char);
            key.push(HEX[(byte & 0x0f) as usize] as char);
        }
        self.state_dir.join("checkpoints").join(bot_id).join(key)
    }
}

pub fn refuse_reason(cwd: &Path) -> Option<&'static str> {
    if !cwd.exists() {
        return Some("directory does not exist");
    }
    if !cwd.is_dir() {
        return Some("path is not a directory");
    }
    let Ok(canonical) = cwd.canonicalize() else {
        return Some("failed to canonicalize directory");
    };
    if canonical.parent().is_none() {
        return Some("filesystem root is refused");
    }
    if let Some(home) = env::var_os("HOME") {
        let home = PathBuf::from(home);
        let home = home.canonicalize().unwrap_or(home);
        if canonical == home {
            return Some("home directory is refused");
        }
    }
    None
}

fn checked_cwd(cwd: &Path) -> Result<PathBuf, String> {
    if let Some(reason) = refuse_reason(cwd) {
        return Err(reason.into());
    }
    cwd.canonicalize()
        .map_err(|e| format!("failed to canonicalize cwd: {e}"))
}

fn validate_bot_id(bot_id: &str) -> Result<(), String> {
    if bot_id.is_empty()
        || bot_id == "."
        || bot_id == ".."
        || bot_id.chars().any(|c| matches!(c, '/' | '\\'))
    {
        return Err("bot_id must be a single path segment".into());
    }
    Ok(())
}

fn validate_hash(hash: &str) -> Result<(), String> {
    if (4..=64).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("from_hash must be a hexadecimal commit hash".into())
    }
}

fn ensure_shadow_repo(shadow_dir: &Path, cwd: &Path) -> Result<(), String> {
    if shadow_dir.exists() && !shadow_dir.is_dir() {
        return Err("shadow repository path exists and is not a directory".into());
    }
    if !shadow_dir.join("HEAD").is_file() {
        if let Some(parent) = shadow_dir.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create checkpoint parent: {e}"))?;
        }
        init_shadow_repo(shadow_dir, cwd)?;
    }

    let info_dir = shadow_dir.join("info");
    fs::create_dir_all(&info_dir).map_err(|e| format!("failed to create shadow info dir: {e}"))?;
    fs::write(info_dir.join("exclude"), ".git/\nnode_modules/\ntarget/\n")
        .map_err(|e| format!("failed to write shadow exclude file: {e}"))?;

    run_git(shadow_dir, cwd, &["config", "user.name", "paperwork-bot"])?;
    run_git(
        shadow_dir,
        cwd,
        &["config", "user.email", "paperwork-bot@localhost"],
    )?;
    run_git(shadow_dir, cwd, &["config", "commit.gpgsign", "false"])?;
    let hooks = shadow_dir.join("hooks").to_string_lossy().into_owned();
    run_git(shadow_dir, cwd, &["config", "core.hooksPath", &hooks])?;
    Ok(())
}

fn git_command(shadow_dir: &Path, cwd: &Path) -> Command {
    let mut cmd = Command::new("git");
    for (k, _) in std::env::vars() {
        if k.starts_with("GIT_") {
            cmd.env_remove(k);
        }
    }
    cmd.env("GIT_DIR", shadow_dir);
    cmd.env("GIT_WORK_TREE", cwd);
    cmd.env("GIT_INDEX_FILE", shadow_dir.join("index"));
    cmd
}

fn init_shadow_repo(shadow_dir: &Path, cwd: &Path) -> Result<(), String> {
    let mut cmd = git_command(shadow_dir, cwd);
    cmd.arg("init").arg("-q").arg(shadow_dir);
    finish_git(cmd, "init -q").map(|_| ())
}

fn run_git(shadow_dir: &Path, cwd: &Path, args: &[&str]) -> Result<Output, String> {
    let mut cmd = git_command(shadow_dir, cwd);
    cmd.args(args);
    finish_git(cmd, &args.join(" "))
}

fn finish_git(mut cmd: Command, description: &str) -> Result<Output, String> {
    let output = cmd
        .output()
        .map_err(|e| format!("failed to run git {description}: {e}"))?;
    if output.status.success() {
        return Ok(output);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(format!(
        "git {description} failed with {}: {}",
        output.status,
        stderr.trim()
    ))
}

fn parse_name_status_z(bytes: &[u8]) -> Result<Vec<ChangedFile>, String> {
    let mut fields: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    if matches!(fields.last(), Some(last) if last.is_empty()) {
        fields.pop();
    }
    if !fields.len().is_multiple_of(2) {
        return Err("git diff returned malformed name-status output".into());
    }

    let mut files = Vec::with_capacity(fields.len() / 2);
    for pair in fields.chunks(2) {
        let status = String::from_utf8_lossy(pair[0]).into_owned();
        let path = String::from_utf8_lossy(pair[1]).into_owned();
        if status.is_empty() || path.is_empty() {
            return Err("git diff returned an empty status or path".into());
        }
        files.push(ChangedFile { status, path });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.status.cmp(&b.status)));
    Ok(files)
}
