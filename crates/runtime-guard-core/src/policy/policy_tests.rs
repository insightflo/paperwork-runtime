use super::{find_runtime_broad_scan_command, ScanInput};

fn scan(command: &str) -> ScanInput {
    ScanInput {
        command: command.to_string(),
        ..Default::default()
    }
}

fn decide(input: &ScanInput) -> Option<&'static str> {
    find_runtime_broad_scan_command(input)
}

#[test]
fn generic_commands_keep_repo_scope_and_allowed_file_exemptions() {
    assert_eq!(decide(&scan("tree")), Some("tree"));

    let mut repo_scoped = scan("tree");
    repo_scoped.repo_search_root = Some("/r".to_string());
    assert_eq!(decide(&repo_scoped), None);

    let mut allowed_file = scan("ls -R a.txt");
    allowed_file.working_directory = Some("/w".to_string());
    allowed_file.allowed_paths = vec!["/w/a.txt".to_string()];
    assert_eq!(decide(&allowed_file), None);

    assert_eq!(decide(&scan("ls -R .")), Some("ls -R"));
}

#[test]
fn find_policy_regressions_match_scan_contract() {
    assert_eq!(decide(&scan("find . -type f")), Some("find ."));

    let mut inside_repo = scan("find /repo/src -type f");
    inside_repo.repo_search_root = Some("/repo".to_string());
    assert_eq!(decide(&inside_repo), None);

    assert_eq!(decide(&scan("find -type f")), Some("find ."));
    let mut repo_scoped = scan("find -type f");
    repo_scoped.repo_search_root = Some("/repo".to_string());
    assert_eq!(decide(&repo_scoped), None);
}

#[test]
fn search_policy_regressions_match_scan_contract() {
    assert_eq!(decide(&scan("grep -R needle")), Some("grep -R without path"));
    assert_eq!(decide(&scan("rg TODO .")), Some("rg with a root target"));

    let mut piped = scan("cat f | grep -R n");
    piped.stdin_from_pipe = true;
    assert_eq!(decide(&piped), None);

    let mut embedded = scan("rg \\\"pat\\\"/w");
    embedded.working_directory = Some("/w".to_string());
    assert_eq!(decide(&embedded), Some("rg with a root target"));
}

#[test]
fn overlapping_rows_keep_first_pattern_precedence() {
    assert_eq!(decide(&scan("rg grep -R .")), Some("rg with a root target"));
    assert_eq!(decide(&scan("find .; tree")), Some("find ."));
}
