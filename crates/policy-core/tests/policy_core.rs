use paperwork_policy_core::*;

fn dispatch(role: u8, kind: u8, callable: u8, owner: bool, team: bool) -> u8 {
    eval_bot_dispatch_code(true, true, true, STATUS_ACTIVE, role, kind, callable, owner, team, false)
}
fn registration(role: u8, restricted: bool, matches: bool) -> u8 {
    eval_terminal_registration_code(true, true, true, role, restricted, matches)
}
fn personal(role: u8, action: u8, terminal_owner: bool) -> u8 {
    eval_personal_terminal_cmd_code(true, true, true, true, true, false, true, true, true, BOT_KIND_PERSONAL, false, terminal_owner, role, action, false)
}
fn personal_bot(kind: u8, owner_context_matches: bool) -> u8 {
    eval_personal_terminal_cmd_code(true, true, true, true, true, true, true, true, true, kind, owner_context_matches, true, ROLE_MEMBER, TERM_ACT_EXEC, false)
}
fn worker_human(role: u8, same_team: bool) -> u8 {
    eval_worker_node_cmd_code(true, true, true, true, true, false, true, true, true, role, BOT_KIND_PERSONAL, false, false, same_team, TERM_ACT_EXEC, false)
}
fn worker_bot(role: u8, kind: u8, approved: bool, same_team: bool) -> u8 {
    eval_worker_node_cmd_code(true, true, true, true, true, true, true, true, true, role, kind, approved, same_team, false, TERM_ACT_EXEC, false)
}
fn deny(code: u8) -> bool { (1..=63).contains(&code) }

#[test]
fn verdict_namespaces_and_distinct_branch_codes() {
    assert_eq!(DECISION_ALLOW, 0);
    let denies = [
        DENY_INVALID_ACTOR_CONTEXT, DENY_INVALID_BOT_DESCRIPTOR, DENY_INVALID_ACTOR_ROLE,
        DENY_INVALID_BOT_STATUS, DENY_INVALID_TERMINAL_ACTION, DENY_DISPATCH_COMPANY_MISMATCH,
        DENY_BOT_REVOKED, DENY_BOT_PAUSED, DENY_DISPATCH_VIEWER_FORBIDDEN, DENY_NOT_BOT_OWNER,
        DENY_DISPATCH_TEAM_MISMATCH, DENY_INVALID_SCOPE_RANK, DENY_INVALID_TARGET_COMPANY,
        DENY_REGISTRATION_COMPANY_MISMATCH, DENY_VIEWER_CANNOT_REGISTER_TERMINAL,
        DENY_REGISTRATION_TEAM_MISMATCH, DENY_INVALID_TERMINAL_COMPANY, DENY_INVALID_TERMINAL_OWNER,
        DENY_INVALID_TERMINAL_SCOPE, DENY_EMPTY_COMMAND, DENY_TERMINAL_COMPANY_MISMATCH,
        DENY_BOT_ACTOR_COMPANY_MISMATCH, DENY_INVALID_BOT_SCOPE, DENY_TERMINAL_INACTIVE,
        DENY_PERSONAL_TERMINAL_BOT_ACCESS, DENY_TERMINAL_VIEWER_FORBIDDEN, DENY_PERSONAL_TERMINAL_EXEC,
        DENY_PERSONAL_TERMINAL_ACTOR_ACCESS, DENY_WORKER_NODE_VIEWER, DENY_WORKER_NODE_BOT_ACCESS,
        DENY_WORKER_NODE_ACTOR_ACCESS,
    ];
    assert!(denies.iter().all(|code| deny(*code)));
    for (index, left) in denies.iter().enumerate() {
        for right in denies.iter().skip(index + 1) { assert_ne!(left, right); }
    }
    assert_eq!(REQUIRE_APPROVAL_BOT_DISPATCH, 64);
    assert_eq!(REQUIRE_APPROVAL_TERMINAL_COMMAND, 65);
    assert_ne!(DENY_INVALID_TERMINAL_COMPANY, DENY_INVALID_TERMINAL_OWNER);
    assert_ne!(DENY_DISPATCH_COMPANY_MISMATCH, DENY_REGISTRATION_COMPANY_MISMATCH);
    assert_ne!(DENY_REGISTRATION_COMPANY_MISMATCH, DENY_TERMINAL_COMPANY_MISMATCH);
    assert_ne!(DENY_TERMINAL_COMPANY_MISMATCH, DENY_BOT_ACTOR_COMPANY_MISMATCH);
    assert_ne!(DENY_DISPATCH_TEAM_MISMATCH, DENY_REGISTRATION_TEAM_MISMATCH);
    assert_ne!(DENY_PERSONAL_TERMINAL_BOT_ACCESS, DENY_PERSONAL_TERMINAL_ACTOR_ACCESS);
    assert_ne!(DENY_WORKER_NODE_BOT_ACCESS, DENY_WORKER_NODE_ACTOR_ACCESS);
}

#[test]
fn bot_dispatch_matches_scope_status_and_approval_semantics() {
    assert_eq!(dispatch(ROLE_MEMBER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, false, false), DECISION_ALLOW);
    assert_eq!(dispatch(ROLE_MEMBER, BOT_KIND_PERSONAL, CALLABLE_BY_SELF_ONLY, true, false), DECISION_ALLOW);
    assert_eq!(dispatch(ROLE_ADMIN, BOT_KIND_PERSONAL, CALLABLE_BY_SELF_ONLY, false, true), DENY_NOT_BOT_OWNER);
    assert_eq!(dispatch(ROLE_ADMIN, BOT_KIND_COMPANY, CALLABLE_BY_SELF_ONLY, false, true), DENY_NOT_BOT_OWNER);
    assert_eq!(dispatch(ROLE_ADMIN, BOT_KIND_PERSONAL, CALLABLE_BY_COMPANY, false, true), DENY_NOT_BOT_OWNER);
    assert_eq!(dispatch(ROLE_MEMBER, BOT_KIND_TEAM, CALLABLE_BY_TEAM, false, true), DECISION_ALLOW);
    assert_eq!(dispatch(ROLE_ADMIN, BOT_KIND_TEAM, CALLABLE_BY_TEAM, false, false), DECISION_ALLOW);
    assert_eq!(dispatch(ROLE_MEMBER, BOT_KIND_TEAM, CALLABLE_BY_TEAM, false, false), DENY_DISPATCH_TEAM_MISMATCH);
    assert_eq!(dispatch(ROLE_VIEWER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, false, true), DENY_DISPATCH_VIEWER_FORBIDDEN);
    assert_eq!(eval_bot_dispatch_code(false, true, true, STATUS_ACTIVE, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, false), DENY_INVALID_ACTOR_CONTEXT);
    assert_eq!(eval_bot_dispatch_code(true, false, true, STATUS_ACTIVE, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, false), DENY_INVALID_BOT_DESCRIPTOR);
    assert_eq!(eval_bot_dispatch_code(true, true, false, STATUS_ACTIVE, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, false), DENY_DISPATCH_COMPANY_MISMATCH);
    assert_eq!(eval_bot_dispatch_code(true, true, true, STATUS_REVOKED, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, false), DENY_BOT_REVOKED);
    assert_eq!(eval_bot_dispatch_code(true, true, true, STATUS_PAUSED, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, false), DENY_BOT_PAUSED);
    assert_eq!(eval_bot_dispatch_code(true, true, true, STATUS_ACTIVE, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, true), REQUIRE_APPROVAL_BOT_DISPATCH);
}

#[test]
fn bot_dispatch_out_of_range_scalars_fail_closed() {
    for value in 4..=u8::MAX {
        assert_eq!(dispatch(value, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true), DENY_INVALID_ACTOR_ROLE);
        assert_eq!(eval_bot_dispatch_code(true, true, true, value, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, false), DENY_INVALID_BOT_STATUS);
        assert_eq!(dispatch(ROLE_OWNER, value, CALLABLE_BY_COMPANY, true, true), DENY_INVALID_SCOPE_RANK);
        assert_eq!(dispatch(ROLE_OWNER, BOT_KIND_COMPANY, value, true, true), DENY_INVALID_SCOPE_RANK);
    }
    assert_eq!(eval_bot_dispatch_code(true, true, true, 3, ROLE_OWNER, BOT_KIND_COMPANY, CALLABLE_BY_COMPANY, true, true, false), DENY_INVALID_BOT_STATUS);
}

#[test]
fn terminal_registration_enforces_company_viewer_and_team_boundaries() {
    assert_eq!(registration(ROLE_MEMBER, true, true), DECISION_ALLOW);
    assert_eq!(registration(ROLE_MEMBER, false, false), DECISION_ALLOW);
    assert_eq!(registration(ROLE_ADMIN, true, false), DECISION_ALLOW);
    assert_eq!(registration(ROLE_MEMBER, true, false), DENY_REGISTRATION_TEAM_MISMATCH);
    assert_eq!(registration(ROLE_VIEWER, true, true), DENY_VIEWER_CANNOT_REGISTER_TERMINAL);
    assert_eq!(eval_terminal_registration_code(false, true, true, ROLE_OWNER, false, false), DENY_INVALID_ACTOR_CONTEXT);
    assert_eq!(eval_terminal_registration_code(true, false, true, ROLE_OWNER, false, false), DENY_INVALID_TARGET_COMPANY);
    assert_eq!(eval_terminal_registration_code(true, true, false, ROLE_OWNER, false, false), DENY_REGISTRATION_COMPANY_MISMATCH);
    for value in 4..=u8::MAX { assert_eq!(registration(value, false, false), DENY_INVALID_ACTOR_ROLE); }
}

#[test]
fn personal_terminal_enforces_owner_exec_boundary() {
    assert_eq!(personal(ROLE_MEMBER, TERM_ACT_EXEC, true), DECISION_ALLOW);
    assert_eq!(personal(ROLE_OWNER, TERM_ACT_EXEC, true), DECISION_ALLOW);
    assert_eq!(personal(ROLE_ADMIN, TERM_ACT_EXEC, true), DECISION_ALLOW);
    assert_eq!(personal(ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_PERSONAL_TERMINAL_ACTOR_ACCESS);
    assert_eq!(personal(ROLE_MEMBER, TERM_ACT_STOP, false), DENY_PERSONAL_TERMINAL_ACTOR_ACCESS);
    assert_eq!(personal(ROLE_ADMIN, TERM_ACT_EXEC, false), DENY_PERSONAL_TERMINAL_EXEC);
    assert_eq!(personal(ROLE_OWNER, TERM_ACT_EXEC, false), DENY_PERSONAL_TERMINAL_EXEC);
    assert_eq!(personal(ROLE_ADMIN, TERM_ACT_STOP, false), DECISION_ALLOW);
    assert_eq!(personal(ROLE_OWNER, TERM_ACT_REVOKE, false), DECISION_ALLOW);
    assert_eq!(personal(ROLE_VIEWER, TERM_ACT_EXEC, true), DENY_TERMINAL_VIEWER_FORBIDDEN);
    assert_eq!(personal(ROLE_VIEWER, TERM_ACT_EXEC, false), DENY_PERSONAL_TERMINAL_ACTOR_ACCESS);
    assert_eq!(personal_bot(BOT_KIND_PERSONAL, true), DECISION_ALLOW);
    assert_eq!(personal_bot(BOT_KIND_PERSONAL, false), DENY_PERSONAL_TERMINAL_BOT_ACCESS);
    assert_eq!(personal_bot(BOT_KIND_TEAM, true), DENY_PERSONAL_TERMINAL_BOT_ACCESS);
}

#[test]
fn personal_terminal_common_gates_and_invalid_scalars_fail_closed() {
    assert_eq!(eval_personal_terminal_cmd_code(true, false, true, true, true, false, true, true, true, BOT_KIND_PERSONAL, false, true, ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_INVALID_TERMINAL_COMPANY);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, false, true, true, false, true, true, true, BOT_KIND_PERSONAL, false, true, ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_INVALID_TERMINAL_OWNER);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, true, false, true, false, true, true, true, BOT_KIND_PERSONAL, false, true, ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_EMPTY_COMMAND);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, true, false, true, false, true, true, true, BOT_KIND_PERSONAL, false, true, ROLE_MEMBER, TERM_ACT_STOP, false), DECISION_ALLOW);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, true, true, false, false, true, true, true, BOT_KIND_PERSONAL, false, true, ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_TERMINAL_COMPANY_MISMATCH);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, true, true, true, true, false, true, true, BOT_KIND_PERSONAL, true, true, ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_BOT_ACTOR_COMPANY_MISMATCH);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, true, true, true, true, true, false, true, BOT_KIND_PERSONAL, true, true, ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_INVALID_BOT_SCOPE);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, true, true, true, false, true, true, false, BOT_KIND_PERSONAL, false, true, ROLE_MEMBER, TERM_ACT_EXEC, false), DENY_TERMINAL_INACTIVE);
    assert_eq!(eval_personal_terminal_cmd_code(true, true, true, true, true, false, true, true, true, BOT_KIND_PERSONAL, false, true, ROLE_MEMBER, TERM_ACT_EXEC, true), REQUIRE_APPROVAL_TERMINAL_COMMAND);
    for value in 4..=u8::MAX {
        assert_eq!(personal(value, TERM_ACT_EXEC, true), DENY_INVALID_ACTOR_ROLE);
        assert_eq!(personal(ROLE_MEMBER, value, true), DENY_INVALID_TERMINAL_ACTION);
        assert_eq!(personal_bot(value, true), DENY_INVALID_BOT_SCOPE);
    }
    assert_eq!(personal(ROLE_MEMBER, 3, true), DENY_INVALID_TERMINAL_ACTION);
}

#[test]
fn worker_node_enforces_viewer_team_and_bot_approval_boundaries() {
    assert_eq!(worker_human(ROLE_OWNER, false), DECISION_ALLOW);
    assert_eq!(worker_human(ROLE_ADMIN, false), DENY_WORKER_NODE_ACTOR_ACCESS);
    assert_eq!(worker_human(ROLE_ADMIN, true), DECISION_ALLOW);
    assert_eq!(worker_human(ROLE_MEMBER, true), DECISION_ALLOW);
    assert_eq!(worker_human(ROLE_MEMBER, false), DENY_WORKER_NODE_ACTOR_ACCESS);
    assert_eq!(worker_human(ROLE_VIEWER, true), DENY_WORKER_NODE_VIEWER);
    assert_eq!(worker_bot(ROLE_VIEWER, BOT_KIND_COMPANY, true, true), DENY_WORKER_NODE_VIEWER);
    assert_eq!(worker_bot(ROLE_MEMBER, BOT_KIND_TEAM, true, true), DECISION_ALLOW);
    assert_eq!(worker_bot(ROLE_MEMBER, BOT_KIND_TEAM, true, false), DENY_WORKER_NODE_BOT_ACCESS);
    assert_eq!(worker_bot(ROLE_MEMBER, BOT_KIND_COMPANY, false, true), DENY_WORKER_NODE_BOT_ACCESS);
    assert_eq!(worker_bot(ROLE_MEMBER, BOT_KIND_COMPANY, true, false), DECISION_ALLOW);
    assert_eq!(worker_bot(ROLE_MEMBER, BOT_KIND_PERSONAL, true, true), DENY_WORKER_NODE_BOT_ACCESS);
}

#[test]
fn worker_node_common_gates_and_invalid_scalars_fail_closed() {
    assert_eq!(eval_worker_node_cmd_code(true, false, true, true, true, false, true, true, true, ROLE_OWNER, BOT_KIND_PERSONAL, false, false, false, TERM_ACT_EXEC, false), DENY_INVALID_TERMINAL_COMPANY);
    assert_eq!(eval_worker_node_cmd_code(true, true, false, true, true, false, true, true, true, ROLE_OWNER, BOT_KIND_PERSONAL, false, false, false, TERM_ACT_EXEC, false), DENY_INVALID_TERMINAL_SCOPE);
    assert_eq!(eval_worker_node_cmd_code(true, true, true, false, true, false, true, true, true, ROLE_OWNER, BOT_KIND_PERSONAL, false, false, false, TERM_ACT_EXEC, false), DENY_EMPTY_COMMAND);
    assert_eq!(eval_worker_node_cmd_code(true, true, true, true, false, false, true, true, true, ROLE_OWNER, BOT_KIND_PERSONAL, false, false, false, TERM_ACT_EXEC, false), DENY_TERMINAL_COMPANY_MISMATCH);
    assert_eq!(eval_worker_node_cmd_code(true, true, true, true, true, true, false, true, true, ROLE_MEMBER, BOT_KIND_COMPANY, true, false, false, TERM_ACT_EXEC, false), DENY_BOT_ACTOR_COMPANY_MISMATCH);
    assert_eq!(eval_worker_node_cmd_code(true, true, true, true, true, true, true, false, true, ROLE_MEMBER, BOT_KIND_COMPANY, true, false, false, TERM_ACT_EXEC, false), DENY_INVALID_BOT_SCOPE);
    assert_eq!(eval_worker_node_cmd_code(true, true, true, true, true, false, true, true, false, ROLE_OWNER, BOT_KIND_PERSONAL, false, false, false, TERM_ACT_EXEC, false), DENY_TERMINAL_INACTIVE);
    assert_eq!(eval_worker_node_cmd_code(true, true, true, true, true, false, true, true, true, ROLE_OWNER, BOT_KIND_PERSONAL, false, false, false, TERM_ACT_EXEC, true), REQUIRE_APPROVAL_TERMINAL_COMMAND);
    for value in 4..=u8::MAX {
        assert_eq!(worker_human(value, true), DENY_INVALID_ACTOR_ROLE);
        assert_eq!(eval_worker_node_cmd_code(true, true, true, true, true, false, true, true, true, ROLE_OWNER, BOT_KIND_PERSONAL, false, false, true, value, false), DENY_INVALID_TERMINAL_ACTION);
        assert_eq!(worker_bot(ROLE_MEMBER, value, true, true), DENY_INVALID_BOT_SCOPE);
    }
}

#[test]
fn hermes_ops_mode_is_least_privilege_and_liaison_gated() {
    assert_eq!(eval_hermes_ops_liaison_mode(false, true, HERMES_MODE_ADMIN), HERMES_MODE_NOT_LIAISON);
    assert_eq!(eval_hermes_ops_liaison_mode(true, false, HERMES_MODE_ADMIN), HERMES_MODE_NOT_LIAISON);
    assert_eq!(eval_hermes_ops_liaison_mode(true, true, HERMES_MODE_SUPERVISION), HERMES_MODE_SUPERVISION);
    assert_eq!(eval_hermes_ops_liaison_mode(true, true, HERMES_MODE_RELAY), HERMES_MODE_RELAY);
    assert_eq!(eval_hermes_ops_liaison_mode(true, true, HERMES_MODE_ADMIN), HERMES_MODE_ADMIN);
    for value in [0, 4, 5, 254, 255] { assert_eq!(eval_hermes_ops_liaison_mode(true, true, value), HERMES_MODE_ADVISOR); }
}

#[test]
fn broad_scan_broad_target_cannot_be_bypassed() {
    for bits in 0..64u8 {
        let pathless = bits & 1 != 0;
        let repo = bits & 2 != 0;
        let in_root = bits & 4 != 0;
        let rg = bits & 8 != 0;
        let pipe = bits & 16 != 0;
        let allowed = bits & 32 != 0;
        assert!(eval_search_broad_scan_blocked(true, pathless, repo, in_root, rg, pipe, allowed));
    }
    assert!(!eval_search_broad_scan_blocked(false, true, true, false, false, false, false));
    assert!(!eval_search_broad_scan_blocked(false, false, true, true, false, false, false));
    assert!(!eval_search_broad_scan_blocked(false, false, false, false, true, false, false));
    assert!(!eval_search_broad_scan_blocked(false, true, false, false, false, true, false));
    assert!(eval_search_broad_scan_blocked(false, true, false, false, false, false, true));
    assert!(eval_search_broad_scan_blocked(false, false, false, false, false, false, false));
    assert!(!eval_search_broad_scan_blocked(false, false, false, false, false, false, true));
}
