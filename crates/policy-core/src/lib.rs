#![no_std]
#![forbid(unsafe_code)]
#![deny(missing_docs)]

//! Zero-dependency scalar policy kernels for bot, terminal, liaison, and search decisions.
//! Each kernel encodes the fail-closed branches of the runtime implementation as `u8` verdicts.

#[doc = "Allow verdict shared by all decision kernels."] pub const DECISION_ALLOW: u8 = 0;
#[doc = "invalid_actor_context: actor company_id and user_id must be non-empty."] pub const DENY_INVALID_ACTOR_CONTEXT: u8 = 1;
#[doc = "invalid_bot_descriptor: bot_id, company_id, and owner_user_id must be non-empty."] pub const DENY_INVALID_BOT_DESCRIPTOR: u8 = 2;
#[doc = "Scalar actor role was outside the wire enum."] pub const DENY_INVALID_ACTOR_ROLE: u8 = 3;
#[doc = "Scalar bot status was outside the wire enum."] pub const DENY_INVALID_BOT_STATUS: u8 = 4;
#[doc = "Scalar terminal action was outside the wire enum."] pub const DENY_INVALID_TERMINAL_ACTION: u8 = 5;
#[doc = "company_mismatch: actor and bot belong to different companies."] pub const DENY_DISPATCH_COMPANY_MISMATCH: u8 = 6;
#[doc = "bot_revoked: revoked bots cannot be dispatched."] pub const DENY_BOT_REVOKED: u8 = 7;
#[doc = "bot_paused: paused bots cannot be dispatched."] pub const DENY_BOT_PAUSED: u8 = 8;
#[doc = "viewer_forbidden: viewer role is not permitted to invoke bots."] pub const DENY_DISPATCH_VIEWER_FORBIDDEN: u8 = 9;
#[doc = "not_bot_owner: personal or self-only bots are owner-only."] pub const DENY_NOT_BOT_OWNER: u8 = 10;
#[doc = "team_mismatch: actor is not a member of the bot's team."] pub const DENY_DISPATCH_TEAM_MISMATCH: u8 = 11;
#[doc = "invalid_scope_rank: unrecognized bot scope configuration."] pub const DENY_INVALID_SCOPE_RANK: u8 = 12;
#[doc = "invalid_target_company: target_company_id must be non-empty."] pub const DENY_INVALID_TARGET_COMPANY: u8 = 13;
#[doc = "company_mismatch: cannot register a terminal in another company."] pub const DENY_REGISTRATION_COMPANY_MISMATCH: u8 = 14;
#[doc = "viewer_cannot_register_terminal: viewer cannot register terminals."] pub const DENY_VIEWER_CANNOT_REGISTER_TERMINAL: u8 = 15;
#[doc = "team_mismatch: member can only register a terminal for their own team."] pub const DENY_REGISTRATION_TEAM_MISMATCH: u8 = 16;
#[doc = "invalid_terminal_context: terminal company_id must be non-empty."] pub const DENY_INVALID_TERMINAL_COMPANY: u8 = 17;
#[doc = "invalid_terminal_context: personal terminal owner_user_id must be non-empty."] pub const DENY_INVALID_TERMINAL_OWNER: u8 = 18;
#[doc = "invalid_terminal_scope: worker node requires a non-empty terminal_team_id."] pub const DENY_INVALID_TERMINAL_SCOPE: u8 = 19;
#[doc = "empty_command: terminal command must be non-empty."] pub const DENY_EMPTY_COMMAND: u8 = 20;
#[doc = "company_mismatch: actor and terminal belong to different companies."] pub const DENY_TERMINAL_COMPANY_MISMATCH: u8 = 21;
#[doc = "company_mismatch: bot actor and terminal belong to different companies."] pub const DENY_BOT_ACTOR_COMPANY_MISMATCH: u8 = 22;
#[doc = "invalid_bot_scope: bot actor lacks owner or team scope required by its kind."] pub const DENY_INVALID_BOT_SCOPE: u8 = 23;
#[doc = "terminal_inactive: inactive or revoked terminals cannot execute commands."] pub const DENY_TERMINAL_INACTIVE: u8 = 24;
#[doc = "personal_terminal_access_denied: only the owner's explicit-context personal bot may access."] pub const DENY_PERSONAL_TERMINAL_BOT_ACCESS: u8 = 25;
#[doc = "viewer_forbidden: viewer role cannot execute terminal commands."] pub const DENY_TERMINAL_VIEWER_FORBIDDEN: u8 = 26;
#[doc = "personal_terminal_exec_denied: privileged users may stop or revoke, never exec, another user's terminal."] pub const DENY_PERSONAL_TERMINAL_EXEC: u8 = 27;
#[doc = "personal_terminal_access_denied: actor cannot access another user's personal terminal."] pub const DENY_PERSONAL_TERMINAL_ACTOR_ACCESS: u8 = 28;
#[doc = "worker_node_viewer_denied: viewer role is denied worker node access."] pub const DENY_WORKER_NODE_VIEWER: u8 = 29;
#[doc = "worker_node_access_denied: bot is not an approved team/company bot for this worker node."] pub const DENY_WORKER_NODE_BOT_ACCESS: u8 = 30;
#[doc = "worker_node_access_denied: actor does not match the worker node team."] pub const DENY_WORKER_NODE_ACTOR_ACCESS: u8 = 31;
#[doc = "bot_approval_required: bot requires explicit approval before dispatch."] pub const REQUIRE_APPROVAL_BOT_DISPATCH: u8 = 64;
#[doc = "terminal_command_approval_required: terminal command requires approval before execution."] pub const REQUIRE_APPROVAL_TERMINAL_COMMAND: u8 = 65;

#[doc = "Owner actor role."] pub const ROLE_OWNER: u8 = 0;
#[doc = "Admin actor role."] pub const ROLE_ADMIN: u8 = 1;
#[doc = "Member actor role."] pub const ROLE_MEMBER: u8 = 2;
#[doc = "Viewer actor role."] pub const ROLE_VIEWER: u8 = 3;
#[doc = "Active bot status."] pub const STATUS_ACTIVE: u8 = 0;
#[doc = "Paused bot status."] pub const STATUS_PAUSED: u8 = 1;
#[doc = "Revoked bot status."] pub const STATUS_REVOKED: u8 = 2;
#[doc = "Personal bot kind."] pub const BOT_KIND_PERSONAL: u8 = 0;
#[doc = "Team bot kind."] pub const BOT_KIND_TEAM: u8 = 1;
#[doc = "Company bot kind."] pub const BOT_KIND_COMPANY: u8 = 2;
#[doc = "Self-only callable scope."] pub const CALLABLE_BY_SELF_ONLY: u8 = 0;
#[doc = "Team callable scope."] pub const CALLABLE_BY_TEAM: u8 = 1;
#[doc = "Company callable scope."] pub const CALLABLE_BY_COMPANY: u8 = 2;
#[doc = "Terminal execute action."] pub const TERM_ACT_EXEC: u8 = 0;
#[doc = "Terminal stop action."] pub const TERM_ACT_STOP: u8 = 1;
#[doc = "Terminal revoke action."] pub const TERM_ACT_REVOKE: u8 = 2;
#[doc = "Least-privilege Hermes advisor mode."] pub const HERMES_MODE_ADVISOR: u8 = 0;
#[doc = "Hermes supervision mode."] pub const HERMES_MODE_SUPERVISION: u8 = 1;
#[doc = "Hermes relay mode."] pub const HERMES_MODE_RELAY: u8 = 2;
#[doc = "Hermes admin mode."] pub const HERMES_MODE_ADMIN: u8 = 3;
#[doc = "Sentinel used when the agent is not a Hermes Operations liaison."] pub const HERMES_MODE_NOT_LIAISON: u8 = 255;

/// Evaluate bot dispatch eligibility and its approval gate.
///
/// Boolean inputs are precomputed scalar facts: context/descriptor fields are non-empty after the
/// caller's wire-level validation, `same_company` is exact company equality, `actor_is_owner` is
/// exact actor/owner user equality, and `same_team` is true only for equal non-empty team IDs.
#[allow(clippy::too_many_arguments)]
pub fn eval_bot_dispatch_code(
    actor_context_valid: bool, bot_descriptor_valid: bool, same_company: bool,
    bot_status: u8, actor_role: u8, bot_kind: u8, callable_by: u8,
    actor_is_owner: bool, same_team: bool, requires_approval: bool,
) -> u8 {
    if !actor_context_valid { return DENY_INVALID_ACTOR_CONTEXT; }
    if !bot_descriptor_valid { return DENY_INVALID_BOT_DESCRIPTOR; }
    if !same_company { return DENY_DISPATCH_COMPANY_MISMATCH; }
    if bot_status == STATUS_REVOKED { return DENY_BOT_REVOKED; }
    if bot_status == STATUS_PAUSED { return DENY_BOT_PAUSED; }
    if bot_status != STATUS_ACTIVE { return DENY_INVALID_BOT_STATUS; }
    if actor_role > ROLE_VIEWER { return DENY_INVALID_ACTOR_ROLE; }
    if actor_role == ROLE_VIEWER { return DENY_DISPATCH_VIEWER_FORBIDDEN; }
    if bot_kind > BOT_KIND_COMPANY || callable_by > CALLABLE_BY_COMPANY { return DENY_INVALID_SCOPE_RANK; }
    let effective_rank = if bot_kind < callable_by { bot_kind } else { callable_by };
    if effective_rank == 0 {
        if !actor_is_owner { return DENY_NOT_BOT_OWNER; }
    } else if effective_rank == 1 {
        if !actor_is_owner && actor_role > ROLE_ADMIN && !same_team { return DENY_DISPATCH_TEAM_MISMATCH; }
    } else if effective_rank != 2 {
        return DENY_INVALID_SCOPE_RANK;
    }
    if requires_approval { return REQUIRE_APPROVAL_BOT_DISPATCH; }
    DECISION_ALLOW
}

/// Evaluate terminal registration eligibility.
///
/// `target_team_restricted` represents a present non-empty target team; when present,
/// `actor_team_matches_target` is exact equality with the actor's team.
pub fn eval_terminal_registration_code(
    actor_context_valid: bool, target_company_valid: bool, same_company: bool,
    actor_role: u8, target_team_restricted: bool, actor_team_matches_target: bool,
) -> u8 {
    if !actor_context_valid { return DENY_INVALID_ACTOR_CONTEXT; }
    if actor_role > ROLE_VIEWER { return DENY_INVALID_ACTOR_ROLE; }
    if !target_company_valid { return DENY_INVALID_TARGET_COMPANY; }
    if !same_company { return DENY_REGISTRATION_COMPANY_MISMATCH; }
    if actor_role == ROLE_VIEWER { return DENY_VIEWER_CANNOT_REGISTER_TERMINAL; }
    if target_team_restricted && actor_role > ROLE_ADMIN && !actor_team_matches_target { return DENY_REGISTRATION_TEAM_MISMATCH; }
    DECISION_ALLOW
}

/// Evaluate a personal-terminal command, including bot and human ownership boundaries.
///
/// `bot_actor_scope_valid` is the kind-specific non-empty owner/team scope check from the runtime.
/// `bot_owner_context_matches` is the conjunction of `explicit_owner_context` and exact bot-owner
/// to terminal-owner equality. `approval_required` is `dangerous || requires_approval`.
#[allow(clippy::too_many_arguments)]
pub fn eval_personal_terminal_cmd_code(
    actor_context_valid: bool, terminal_company_valid: bool, terminal_owner_valid: bool,
    command_nonempty: bool, same_company: bool, bot_actor_present: bool,
    bot_actor_same_company: bool, bot_actor_scope_valid: bool, terminal_active: bool,
    bot_kind: u8, bot_owner_context_matches: bool, actor_is_terminal_owner: bool,
    actor_role: u8, action: u8, approval_required: bool,
) -> u8 {
    if !actor_context_valid { return DENY_INVALID_ACTOR_CONTEXT; }
    if actor_role > ROLE_VIEWER { return DENY_INVALID_ACTOR_ROLE; }
    if !terminal_company_valid { return DENY_INVALID_TERMINAL_COMPANY; }
    if !terminal_owner_valid { return DENY_INVALID_TERMINAL_OWNER; }
    if action > TERM_ACT_REVOKE { return DENY_INVALID_TERMINAL_ACTION; }
    if action == TERM_ACT_EXEC && !command_nonempty { return DENY_EMPTY_COMMAND; }
    if !same_company { return DENY_TERMINAL_COMPANY_MISMATCH; }
    if bot_actor_present {
        if !bot_actor_same_company { return DENY_BOT_ACTOR_COMPANY_MISMATCH; }
        if bot_kind > BOT_KIND_COMPANY || !bot_actor_scope_valid { return DENY_INVALID_BOT_SCOPE; }
    }
    if !terminal_active { return DENY_TERMINAL_INACTIVE; }
    if bot_actor_present {
        if bot_kind != BOT_KIND_PERSONAL || !bot_owner_context_matches { return DENY_PERSONAL_TERMINAL_BOT_ACCESS; }
    } else if actor_is_terminal_owner {
        if actor_role == ROLE_VIEWER { return DENY_TERMINAL_VIEWER_FORBIDDEN; }
    } else if actor_role == ROLE_OWNER || actor_role == ROLE_ADMIN {
        if action == TERM_ACT_EXEC { return DENY_PERSONAL_TERMINAL_EXEC; }
    } else {
        return DENY_PERSONAL_TERMINAL_ACTOR_ACCESS;
    }
    if approval_required { return REQUIRE_APPROVAL_TERMINAL_COMMAND; }
    DECISION_ALLOW
}

/// Evaluate a worker-node command, including approved bot and team boundaries.
///
/// `bot_same_team` and `actor_same_team` are true only for equal non-empty team IDs. The other
/// scalar facts mirror the same terminal, company, scope, activity, and approval inputs as the
/// personal-terminal kernel.
#[allow(clippy::too_many_arguments)]
pub fn eval_worker_node_cmd_code(
    actor_context_valid: bool, terminal_company_valid: bool, terminal_team_valid: bool,
    command_nonempty: bool, same_company: bool, bot_actor_present: bool,
    bot_actor_same_company: bool, bot_actor_scope_valid: bool, terminal_active: bool,
    actor_role: u8, bot_kind: u8, bot_approved: bool, bot_same_team: bool,
    actor_same_team: bool, action: u8, approval_required: bool,
) -> u8 {
    if !actor_context_valid { return DENY_INVALID_ACTOR_CONTEXT; }
    if actor_role > ROLE_VIEWER { return DENY_INVALID_ACTOR_ROLE; }
    if !terminal_company_valid { return DENY_INVALID_TERMINAL_COMPANY; }
    if !terminal_team_valid { return DENY_INVALID_TERMINAL_SCOPE; }
    if action > TERM_ACT_REVOKE { return DENY_INVALID_TERMINAL_ACTION; }
    if action == TERM_ACT_EXEC && !command_nonempty { return DENY_EMPTY_COMMAND; }
    if !same_company { return DENY_TERMINAL_COMPANY_MISMATCH; }
    if bot_actor_present {
        if !bot_actor_same_company { return DENY_BOT_ACTOR_COMPANY_MISMATCH; }
        if bot_kind > BOT_KIND_COMPANY || !bot_actor_scope_valid { return DENY_INVALID_BOT_SCOPE; }
    }
    if !terminal_active { return DENY_TERMINAL_INACTIVE; }
    if actor_role == ROLE_VIEWER { return DENY_WORKER_NODE_VIEWER; }
    if bot_actor_present {
        let team_allowed = bot_kind == BOT_KIND_TEAM && bot_approved && bot_same_team;
        let company_allowed = bot_kind == BOT_KIND_COMPANY && bot_approved;
        if !team_allowed && !company_allowed { return DENY_WORKER_NODE_BOT_ACCESS; }
    } else {
        let role_allowed = actor_role == ROLE_OWNER || ((actor_role == ROLE_ADMIN || actor_role == ROLE_MEMBER) && actor_same_team);
        if !role_allowed { return DENY_WORKER_NODE_ACTOR_ACCESS; }
    }
    if approval_required { return REQUIRE_APPROVAL_TERMINAL_COMMAND; }
    DECISION_ALLOW
}

/// Resolve the least-privilege Hermes Operations liaison mode.
pub fn eval_hermes_ops_liaison_mode(adapter_is_hermes_local: bool, has_any_liaison_marker: bool, raw_mode: u8) -> u8 {
    if !adapter_is_hermes_local || !has_any_liaison_marker { return HERMES_MODE_NOT_LIAISON; }
    if raw_mode == HERMES_MODE_SUPERVISION || raw_mode == HERMES_MODE_RELAY || raw_mode == HERMES_MODE_ADMIN { return raw_mode; }
    HERMES_MODE_ADVISOR
}

/// Evaluate whether an `rg`/`grep` search command is a blocked broad scan.
pub fn eval_search_broad_scan_blocked(
    has_broad_target: bool, is_pathless: bool, repo_search_allowed: bool,
    all_in_repo_root: bool, is_rg: bool, stdin_from_pipe: bool, all_targets_allowed: bool,
) -> bool {
    if has_broad_target { return true; }
    let in_repo = repo_search_allowed && (is_pathless || all_in_repo_root);
    if in_repo || is_rg || (stdin_from_pipe && is_pathless) { return false; }
    if is_pathless || !all_targets_allowed { return true; }
    false
}
