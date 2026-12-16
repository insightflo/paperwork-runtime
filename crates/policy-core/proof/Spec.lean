module
prelude
public import Trusted.MirSemantics

@[expose] public section

namespace Spec

open Trusted.MirAst Trusted.MirSemantics

/-- A scalar decision is neither an allow nor an approval outcome. -/
noncomputable def closedNegative (r : Int) : Prop :=
  r ≠ 0 ∧ r ≠ 64 ∧ r ≠ 65

/-- Security contract for `eval_bot_dispatch_code`: cross-company dispatch is
never allowed, viewers never reach an affirmative decision, and every scalar
outside the closed wire enums fails closed. All typed inputs are in scope so
the full `u8` boundary, including invalid enum tags, is quantified. -/
noncomputable def botDispatchContract : FnContract :=
  { safetyPre := fun _ => True
    behaviorPre := fun _ => True
    postReturn := fun q out =>
      match q.args, out.ret with
      | [.bool actorContextValid, .bool botDescriptorValid, .bool sameCompany,
         .scalar botStatus, .scalar actorRole, .scalar botKind, .scalar callableBy,
         .bool actorIsOwner, .bool sameTeam, .bool requiresApproval], .scalar ret =>
        let r := scalarAsInt ret
        let status := scalarAsInt botStatus
        let role := scalarAsInt actorRole
        let kind := scalarAsInt botKind
        let callable := scalarAsInt callableBy
        (sameCompany = false → r ≠ 0) ∧
        (role = 3 → closedNegative r) ∧
        ((3 < role ∨ 2 < status ∨ 2 < kind ∨ 2 < callable) → closedNegative r)
      | _, _ => False
    postUnwind := fun _ _ => False
    effects := EffectMask.totalNormal }

noncomputable def botDispatchEntry : ContractEntry :=
  { identity := "rust-path-v1::eval_bot_dispatch_code"
    contract := botDispatchContract
    signature := some
      { isUnsafe := false
        params := [.bool, .bool, .bool, .int .i8 false, .int .i8 false,
          .int .i8 false, .int .i8 false, .bool, .bool, .bool]
        ret := .int .i8 false }
    requireInhabited := true }

/-- Security contract for `eval_terminal_registration_code`: terminal creation
cannot cross a company boundary, viewers cannot reach an affirmative decision,
and unknown actor-role tags fail closed. -/
noncomputable def terminalRegistrationContract : FnContract :=
  { safetyPre := fun _ => True
    behaviorPre := fun _ => True
    postReturn := fun q out =>
      match q.args, out.ret with
      | [.bool actorContextValid, .bool targetCompanyValid, .bool sameCompany,
         .scalar actorRole, .bool targetTeamRestricted,
         .bool actorTeamMatchesTarget], .scalar ret =>
        let r := scalarAsInt ret
        let role := scalarAsInt actorRole
        (sameCompany = false → r ≠ 0) ∧
        (role = 3 → closedNegative r) ∧
        (3 < role → closedNegative r)
      | _, _ => False
    postUnwind := fun _ _ => False
    effects := EffectMask.totalNormal }

noncomputable def terminalRegistrationEntry : ContractEntry :=
  { identity := "rust-path-v1::eval_terminal_registration_code"
    contract := terminalRegistrationContract
    signature := some
      { isUnsafe := false
        params := [.bool, .bool, .bool, .int .i8 false, .bool, .bool]
        ret := .int .i8 false }
    requireInhabited := true }

/-- Security contract for `eval_personal_terminal_cmd_code`: a personal
terminal cannot be commanded across companies, a non-owner human cannot execute
on it even when privileged, and unknown role/action tags fail closed. -/
noncomputable def personalTerminalCmdContract : FnContract :=
  { safetyPre := fun _ => True
    behaviorPre := fun _ => True
    postReturn := fun q out =>
      match q.args, out.ret with
      | [.bool actorContextValid, .bool terminalCompanyValid, .bool terminalOwnerValid,
         .bool commandNonempty, .bool sameCompany, .bool botActorPresent,
         .bool botActorSameCompany, .bool botActorScopeValid, .bool terminalActive,
         .scalar botKind, .bool botOwnerContextMatches, .bool actorIsTerminalOwner,
         .scalar actorRole, .scalar action, .bool approvalRequired], .scalar ret =>
        let r := scalarAsInt ret
        let role := scalarAsInt actorRole
        let act := scalarAsInt action
        (sameCompany = false → r ≠ 0) ∧
        ((botActorPresent = false ∧ actorIsTerminalOwner = false ∧ act = 0) →
          closedNegative r) ∧
        ((3 < role ∨ 2 < act) → closedNegative r)
      | _, _ => False
    postUnwind := fun _ _ => False
    effects := EffectMask.totalNormal }

noncomputable def personalTerminalCmdEntry : ContractEntry :=
  { identity := "rust-path-v1::eval_personal_terminal_cmd_code"
    contract := personalTerminalCmdContract
    signature := some
      { isUnsafe := false
        params := [.bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool,
          .int .i8 false, .bool, .bool, .int .i8 false, .int .i8 false, .bool]
        ret := .int .i8 false }
    requireInhabited := true }

/-- Security contract for `eval_worker_node_cmd_code`: worker-node commands
cannot cross companies, viewers cannot reach an affirmative decision, and
unknown role/action tags fail closed. -/
noncomputable def workerNodeCmdContract : FnContract :=
  { safetyPre := fun _ => True
    behaviorPre := fun _ => True
    postReturn := fun q out =>
      match q.args, out.ret with
      | [.bool actorContextValid, .bool terminalCompanyValid, .bool terminalTeamValid,
         .bool commandNonempty, .bool sameCompany, .bool botActorPresent,
         .bool botActorSameCompany, .bool botActorScopeValid, .bool terminalActive,
         .scalar actorRole, .scalar botKind, .bool botApproved, .bool botSameTeam,
         .bool actorSameTeam, .scalar action, .bool approvalRequired], .scalar ret =>
        let r := scalarAsInt ret
        let role := scalarAsInt actorRole
        let act := scalarAsInt action
        (sameCompany = false → r ≠ 0) ∧
        (role = 3 → closedNegative r) ∧
        ((3 < role ∨ 2 < act) → closedNegative r)
      | _, _ => False
    postUnwind := fun _ _ => False
    effects := EffectMask.totalNormal }

noncomputable def workerNodeCmdEntry : ContractEntry :=
  { identity := "rust-path-v1::eval_worker_node_cmd_code"
    contract := workerNodeCmdContract
    signature := some
      { isUnsafe := false
        params := [.bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool,
          .int .i8 false, .int .i8 false, .bool, .bool, .bool, .int .i8 false, .bool]
        ret := .int .i8 false }
    requireInhabited := true }

/-- Security contract for `eval_hermes_ops_liaison_mode`: non-liaisons receive
only the not-liaison sentinel, unauthenticated or unknown modes collapse to the
least-privilege advisor mode, and only the three valid modes preserve their tag. -/
noncomputable def hermesOpsLiaisonContract : FnContract :=
  { safetyPre := fun _ => True
    behaviorPre := fun _ => True
    postReturn := fun q out =>
      match q.args, out.ret with
      | [.bool adapterIsHermesLocal, .bool hasAnyLiaisonMarker, .scalar rawMode],
        .scalar ret =>
        let r := scalarAsInt ret
        let mode := scalarAsInt rawMode
        ((adapterIsHermesLocal = false ∨ hasAnyLiaisonMarker = false) → r = 255) ∧
        ((adapterIsHermesLocal = true ∧ hasAnyLiaisonMarker = true ∧
          (mode = 0 ∨ 3 < mode)) → r = 0) ∧
        ((adapterIsHermesLocal = true ∧ hasAnyLiaisonMarker = true ∧
          1 ≤ mode ∧ mode ≤ 3) → r = mode)
      | _, _ => False
    postUnwind := fun _ _ => False
    effects := EffectMask.totalNormal }

noncomputable def hermesOpsLiaisonEntry : ContractEntry :=
  { identity := "rust-path-v1::eval_hermes_ops_liaison_mode"
    contract := hermesOpsLiaisonContract
    signature := some
      { isUnsafe := false
        params := [.bool, .bool, .int .i8 false]
        ret := .int .i8 false }
    requireInhabited := true }

/-- Security contract for `eval_search_broad_scan_blocked`: an explicitly broad
search target is blocked unconditionally and cannot be bypassed by repo-local,
pipe, tool-name, or target-list exceptions. -/
noncomputable def searchBroadScanContract : FnContract :=
  { safetyPre := fun _ => True
    behaviorPre := fun _ => True
    postReturn := fun q out =>
      match q.args, out.ret with
      | [.bool hasBroadTarget, .bool isPathless, .bool repoSearchAllowed,
         .bool allInRepoRoot, .bool isRg, .bool stdinFromPipe,
         .bool allTargetsAllowed], .bool ret =>
        hasBroadTarget = true → ret = true
      | _, _ => False
    postUnwind := fun _ _ => False
    effects := EffectMask.totalNormal }

noncomputable def searchBroadScanEntry : ContractEntry :=
  { identity := "rust-path-v1::eval_search_broad_scan_blocked"
    contract := searchBroadScanContract
    signature := some
      { isUnsafe := false
        params := [.bool, .bool, .bool, .bool, .bool, .bool, .bool]
        ret := .bool }
    requireInhabited := true }

/-- Crate-level specification bundle binding all six Phase 1 policy kernels by
canonical Rust item identity and exact MIR signature. -/
noncomputable def specs : Specs :=
  ContractSpecs
    [ botDispatchEntry
    , terminalRegistrationEntry
    , personalTerminalCmdEntry
    , workerNodeCmdEntry
    , hermesOpsLiaisonEntry
    , searchBroadScanEntry ]

end Spec

end
