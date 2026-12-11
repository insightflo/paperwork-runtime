// Portions adapted from facebookincubator/muse-gadget-sdk (linux/src/musegadget/commands.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! TOCTOU-free owner-only drop-in directory reads: open once (`O_DIRECTORY|O_NOFOLLOW`), `fstat` the fd, then
//! `openat` + `fstat` each file relative to that fd and read it boundedly from the same fd.
use std::ffi::{CStr, CString};
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};
use std::path::Path;

fn last_err(what: &str) -> String {
    format!("{what}: {}", io::Error::last_os_error())
}

fn owned(raw: libc::c_int, what: &str) -> Result<OwnedFd, String> {
    // SAFETY: `raw` is a freshly returned, valid descriptor that nothing else owns.
    if raw < 0 { Err(last_err(what)) } else { Ok(unsafe { OwnedFd::from_raw_fd(raw) }) }
}

/// Owned by the effective uid, of the wanted file type, and not group/world writable.
fn trusted(fd: &OwnedFd, kind: libc::mode_t) -> Result<(), String> {
    // SAFETY: zeroed `stat` is a valid out-parameter for `fstat`.
    let mut st = unsafe { std::mem::zeroed::<libc::stat>() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 { return Err(last_err("fstat")); }
    let mode = st.st_mode as u32;
    if mode & libc::S_IFMT as u32 != kind as u32 { return Err("unexpected file type".into()); }
    if st.st_uid != unsafe { libc::geteuid() } { return Err("not owned by the current user".into()); }
    if mode & 0o022 != 0 { return Err("group/world writable".into()); }
    Ok(())
}

/// Names of `*.json` entries, read through a duplicate of the verified directory fd.
fn json_names(dir: &OwnedFd) -> Result<Vec<String>, String> {
    let dup = unsafe { libc::dup(dir.as_raw_fd()) };
    if dup < 0 { return Err(last_err("dup")); }
    let stream = unsafe { libc::fdopendir(dup) };
    if stream.is_null() { let err = last_err("fdopendir"); unsafe { libc::close(dup) }; return Err(err); }
    let mut names = Vec::new();
    loop {
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() { break; }
        // SAFETY: `d_name` is a NUL-terminated array inside the live dirent.
        let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        if let Some(name) = name.to_str().ok().filter(|n| n.len() > ".json".len() && n.ends_with(".json")) {
            names.push(name.to_owned());
        }
    }
    unsafe { libc::closedir(stream) }; // also closes `dup`
    names.sort();
    Ok(names)
}

fn read_one(dir: &OwnedFd, name: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let c_name = CString::new(name).map_err(|_| "invalid file name".to_string())?;
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
    let fd = owned(unsafe { libc::openat(dir.as_raw_fd(), c_name.as_ptr(), flags) }, "openat")?;
    trusted(&fd, libc::S_IFREG)?;
    let mut raw = Vec::new();
    File::from(fd).take(max_bytes as u64 + 1).read_to_end(&mut raw).map_err(|e| format!("read: {e}"))?;
    if raw.len() > max_bytes { return Err(format!("larger than {max_bytes} bytes")); }
    Ok(raw)
}

/// Reads every trusted `*.json` file of `dir` (sorted); a missing directory yields none, a symlinked, foreign-owned or
/// group/world-writable one is an error. Files failing any check (symlink, irregular, foreign, writable, oversized) are skipped.
pub fn read_owned_json_files(dir: &Path, max_file_bytes: usize) -> Result<Vec<(String, Vec<u8>)>, String> {
    let path = CString::new(dir.as_os_str().as_bytes()).map_err(|_| "invalid dropin directory path".to_string())?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw = unsafe { libc::open(path.as_ptr(), flags) };
    if raw < 0 && io::Error::last_os_error().kind() == io::ErrorKind::NotFound { return Ok(Vec::new()); }
    let dir_fd = owned(raw, "dropin_dir_open_failed")?;
    trusted(&dir_fd, libc::S_IFDIR).map_err(|e| format!("dropin_dir_untrusted: {e}"))?;
    let mut files = Vec::new();
    for name in json_names(&dir_fd)? {
        match read_one(&dir_fd, &name, max_file_bytes) {
            Ok(bytes) => files.push((name, bytes)),
            Err(why) => eprintln!("skipping drop-in file {name}: {why}"),
        }
    }
    Ok(files)
}

/// Liveness probe via `kill(pid, 0)`: `EPERM` means alive, `ESRCH` dead; pid 0 and pids that would
/// wrap into a negative `pid_t` (process-group / broadcast signals) are never probed.
pub fn pid_is_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 { return false; }
    // SAFETY: signal 0 only checks existence and permission; it delivers nothing.
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::fs;

    fn put(dir: &Path, name: &str, body: &str, mode: u32) {
        fs::write(dir.join(name), body).unwrap();
        fs::set_permissions(dir.join(name), fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn reads_only_trusted_sorted_files_and_rejects_bad_directories() {
        let root = std::env::temp_dir().join(format!("nofollow-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (d, loose) = (root.join("d"), root.join("loose"));
        for (p, mode) in [(&d, 0o700), (&loose, 0o770)] { fs::create_dir_all(p).unwrap(); fs::set_permissions(p, fs::Permissions::from_mode(mode)).unwrap(); }
        put(&d, "b.json", "{}", 0o600); put(&d, "a.json", "[1]", 0o644); put(&d, "c.txt", "x", 0o600);
        put(&d, "loose.json", "{}", 0o666); put(&d, "big.json", &"x".repeat(100), 0o600);
        symlink(d.join("a.json"), d.join("link.json")).unwrap();
        let names: Vec<_> = read_owned_json_files(&d, 64).unwrap().into_iter().map(|(n, _)| n).collect();
        assert_eq!(names, ["a.json", "b.json"]);
        symlink(&d, root.join("lnk")).unwrap();
        assert!(read_owned_json_files(&root.join("lnk"), 64).is_err());
        assert!(read_owned_json_files(&loose, 64).unwrap_err().starts_with("dropin_dir_untrusted"));
        assert!(read_owned_json_files(&root.join("none"), 64).unwrap().is_empty());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn pid_probe_handles_alive_dead_and_unsafe_pids() {
        assert!(pid_is_alive(std::process::id()));
        assert!(!pid_is_alive(0) && !pid_is_alive(u32::MAX) && !pid_is_alive(i32::MAX as u32 + 1));
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!pid_is_alive(pid));
    }
}
