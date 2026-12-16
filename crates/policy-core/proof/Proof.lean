module
prelude
public import Expected
import Init.Data.Nat.Basic
import Helpers
namespace Proof
open Trusted.MirAst Trusted.MirSemantics Anneal.MirSymExec Anneal.MirSymExec.SymTree
open Helpers Anneal.InitLemmas
def pred0 (pc : SymBool) (rv : SymVal) : Bool :=
  isClosedNegU8 rv || ((isLitU8 rv 0 || isLitU8 rv 64) && hasAtom pc (atomBool 2 true) &&
    hasAtom pc (atomEqU8 3 0) && hasAtom pc (atomLeU8 4 3) && hasAtom pc (atomNeU8 4 3) &&
    hasAtom pc (atomLeU8 5 2) && hasAtom pc (atomLeU8 6 2))
def pred1 (pc : SymBool) (rv : SymVal) : Bool :=
  isClosedNegU8 rv || (isLitU8 rv 0 && hasAtom pc (atomBool 2 true) &&
    hasAtom pc (atomLeU8 3 3) && hasAtom pc (atomNeU8 3 3))
def pred2 (pc : SymBool) (rv : SymVal) : Bool :=
  isClosedNegU8 rv || ((isLitU8 rv 0 || isLitU8 rv 65) && hasAtom pc (atomBool 4 true) &&
    hasAtom pc (atomLeU8 12 3) && hasAtom pc (atomLeU8 13 2) &&
    (hasAtom pc (atomBool 5 true) || hasAtom pc (atomBool 11 true) || hasAtom pc (atomNeU8 13 0)))
def pred3 (pc : SymBool) (rv : SymVal) : Bool :=
  isClosedNegU8 rv || ((isLitU8 rv 0 || isLitU8 rv 65) && hasAtom pc (atomBool 4 true) &&
    hasAtom pc (atomLeU8 9 3) && hasAtom pc (atomNeU8 9 3) && hasAtom pc (atomLeU8 14 2))
def pred4 (pc : SymBool) (rv : SymVal) : Bool :=
  (isLitU8 rv 255 && (hasAtom pc (atomBool 0 false) || hasAtom pc (atomBool 1 false))) ||
    (isVarU8 rv 2 && hasAtom pc (atomBool 0 true) && hasAtom pc (atomBool 1 true) &&
      (hasAtom pc (atomEqU8 2 1) || hasAtom pc (atomEqU8 2 2) || hasAtom pc (atomEqU8 2 3))) ||
    (isLitU8 rv 0 && hasAtom pc (atomBool 0 true) && hasAtom pc (atomBool 1 true) &&
      hasAtom pc (atomNeU8 2 1) && hasAtom pc (atomNeU8 2 2) && hasAtom pc (atomNeU8 2 3))
def isBoolSym : SymVal → Bool | .bool _ => true | _ => false
theorem isBoolSym_sound {rv : SymVal} (h : isBoolSym rv = true) (env : SymEnv) : ∃ b, rv.eval env = Val.bool b := by
  unfold isBoolSym at h; split at h
  · exact ⟨_, rfl⟩
  · cases h
def pred5 (pc : SymBool) (rv : SymVal) : Bool :=
  isLitBool rv true || (isBoolSym rv && hasAtom pc (atomBool 0 false))
theorem env_bool_at {args : List Val} {tys : List MirTy} {i : Nat}
    (hValid : checkArgsMatch args tys = true) (hty : Trusted.MirSemantics.getElem? tys i = some .bool) :
    ∃ b, envOfList args i = .bool b := by
  induction tys generalizing args i with
  | nil => cases i <;> cases hty
  | cons ty tys ih =>
    cases args with
    | nil => cases hValid
    | cons v rest =>
      have hv := bool_and_left hValid; have hrest := bool_and_right hValid
      cases i with
      | zero =>
        injection hty with htyeq; subst htyeq; exact peel_bool hv
      | succ j => exact ih (args := rest) hrest hty
theorem env_u8_at {args : List Val} {tys : List MirTy} {i : Nat}
    (hValid : checkArgsMatch args tys = true) (hty : Trusted.MirSemantics.getElem? tys i = some (.int .i8 false)) :
    ∃ n, n < U8_MOD ∧ envOfList args i = Helpers.u8Val n := by
  induction tys generalizing args i with
  | nil => cases i <;> cases hty
  | cons ty tys ih =>
    cases args with
    | nil => cases hValid
    | cons v rest =>
      have hv := bool_and_left hValid; have hrest := bool_and_right hValid
      cases i with
      | zero =>
        injection hty with htyeq; subst htyeq; exact peel_u8 hv
      | succ j => exact ih (args := rest) hrest hty
theorem eval_var_bool_of_env {env : SymEnv} {idx : Nat} {b : Bool} (h : env idx = .bool b) :
    (SymBool.var idx).eval env = b := by dsimp [SymBool.eval]; rw [h]
theorem eval_var_u8_of_env {env : SymEnv} {idx n : Nat} (h : env idx = Helpers.u8Val n) (hn : n < U8_MOD) :
    (SymScalar.var idx .i8 false).eval env = ⟨.i8, false, BitVec.ofNat 128 n⟩ := by
  dsimp only [SymScalar.eval]; rw [h]; dsimp only [Helpers.u8Val]; rw [truncateBitsComp_u8_of_lt n hn]
theorem int_eval_var_u8_of_env {env : SymEnv} {idx n : Nat} (h : env idx = Helpers.u8Val n) (hn : n < U8_MOD) :
    scalarAsInt ((SymScalar.var idx .i8 false).eval env) = Int.ofNat n := by
  rw [eval_var_u8_of_env h hn]; exact decodeScalar_u8 n hn
theorem atomBool_eval_of_hasAtom {pc : SymBool} {env : SymEnv} {idx : Nat} {val b : Bool}
    (hHas : hasAtom pc (atomBool idx val) = true) (hpc : pc.eval env = true) (hEnv : env idx = .bool b) :
    (SymBool.var idx).eval env = val := by
  let ⟨sub, ha, he⟩ := hasAtom_sound hHas hpc; rw [eval_var_bool_of_env hEnv, atomBool_sound ha he hEnv]
theorem atomEqU8_of_hasAtom {pc : SymBool} {env : SymEnv} {idx k n : Nat}
    (hHas : hasAtom pc (atomEqU8 idx k) = true) (hpc : pc.eval env = true)
    (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n = k := by
  let ⟨sub, ha, he⟩ := hasAtom_sound hHas hpc; exact atomEqU8_sound ha he hEnv hn hk
theorem atomNeU8_of_hasAtom {pc : SymBool} {env : SymEnv} {idx k n : Nat}
    (hHas : hasAtom pc (atomNeU8 idx k) = true) (hpc : pc.eval env = true)
    (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n ≠ k := by
  let ⟨sub, ha, he⟩ := hasAtom_sound hHas hpc; exact atomNeU8_sound ha he hEnv hn hk
theorem atomLeU8_of_hasAtom {pc : SymBool} {env : SymEnv} {idx k n : Nat}
    (hHas : hasAtom pc (atomLeU8 idx k) = true) (hpc : pc.eval env = true)
    (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n ≤ k := by
  let ⟨sub, ha, he⟩ := hasAtom_sound hHas hpc; exact atomLeU8_sound ha he hEnv hn hk
theorem int_not_gt_of_le {n k : Nat} (h : n ≤ k) : ¬ (Int.ofNat k < Int.ofNat n) := by
  intro hlt; exact Nat.not_lt_of_le h ((int_ofNat_lt_iff k n).mp hlt)
theorem int_ne_of_nat_ne {n k : Nat} (h : n ≠ k) : Int.ofNat n ≠ Int.ofNat k := by
  intro hi; exact h (Int.ofNat.inj hi)
theorem scalarAsInt_u8 (n : Nat) (hn : n < U8_MOD) :
    scalarAsInt ⟨.i8, false, BitVec.ofNat 128 n⟩ = Int.ofNat n := decodeScalar_u8 n hn
theorem closedNegativeU8_of_pred {rv : SymVal} {env : SymEnv} (h : isClosedNegU8 rv = true) :
    ∃ n, rv.eval env = Helpers.u8Val n ∧
      scalarAsInt ⟨.i8, false, BitVec.ofNat 128 n⟩ = Int.ofNat n ∧ Spec.closedNegative (Int.ofNat n) := by
  let ⟨n, h1, h31, hv⟩ := isClosedNegU8_sound h env; have hn : n < U8_MOD := Nat.lt_of_le_of_lt h31 (by decide); exact ⟨n, hv, decodeScalar_u8 n hn, closedNegative_of_range h1 h31⟩
theorem pred0_post (args : List Val) (pc : SymBool) (rv : SymVal)
    (hValid : ValidEntryArgs Captured.body_0 args) (hpc : pc.eval (envOfList args) = true) (hp : pred0 pc rv = true) :
    Spec.botDispatchContract.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩ := by
  let env := envOfList args
  have hTys : bodyParamTys Captured.body_0 = [.bool, .bool, .bool, .int .i8 false, .int .i8 false, .int .i8 false, .int .i8 false, .bool, .bool, .bool] := rfl; have hMap : List.map (SymVal.eval env) (mkSymArgs 0 (bodyParamTys Captured.body_0)) = args := mkSymArgs_eval_envOfList hValid rfl
  rw [hTys] at hMap; dsimp only [mkSymArgs, List.map, SymVal.eval] at hMap
  dsimp only [pred0] at hp; rw [bool_or_eq_true_iff] at hp
  cases hp with
  | inl hn =>
    let ⟨n, hr, hri, hc⟩ := closedNegativeU8_of_pred (env := env) hn; rw [hr]; rw [← hMap]; dsimp only [Spec.botDispatchContract, Helpers.u8Val]; rw [hri]; exact ⟨fun _ => hc.1, fun _ => hc, fun _ => hc⟩
  | inr hp0 =>
    let ⟨statusN, statusB, statusE⟩ := env_u8_at (i := 3) hValid rfl; let ⟨roleN, roleB, roleE⟩ := env_u8_at (i := 4) hValid rfl; let ⟨kindN, kindB, kindE⟩ := env_u8_at (i := 5) hValid rfl; let ⟨callN, callB, callE⟩ := env_u8_at (i := 6) hValid rfl; let ⟨sameB, sameE⟩ := env_bool_at (i := 2) hValid rfl; have hAnd5 := bool_and_left hp0; have hAnd4 := bool_and_left hAnd5; have hAnd3 := bool_and_left hAnd4; have hAnd2 := bool_and_left hAnd3; have hAnd1 := bool_and_left hAnd2; have hLit := bool_and_left hAnd1; have hSame := atomBool_eval_of_hasAtom (bool_and_right hAnd1) hpc sameE; have hStatusNat := atomEqU8_of_hasAtom (bool_and_right hAnd2) hpc statusE statusB (by decide); have hRoleLe := atomLeU8_of_hasAtom (bool_and_right hAnd3) hpc roleE roleB (by decide); have hRoleNe := atomNeU8_of_hasAtom (bool_and_right hAnd4) hpc roleE roleB (by decide); have hKindLe := atomLeU8_of_hasAtom (bool_and_right hAnd5) hpc kindE kindB (by decide); have hCallLe := atomLeU8_of_hasAtom (bool_and_right hp0) hpc callE callB (by decide); rw [bool_or_eq_true_iff] at hLit; cases hLit with
    | inl h0 =>
      rw [isLitU8_sound h0 env]; rw [← hMap]; dsimp only [Spec.botDispatchContract, Helpers.u8Val]; rw [int_eval_var_u8_of_env statusE statusB, int_eval_var_u8_of_env roleE roleB,
        int_eval_var_u8_of_env kindE kindB, int_eval_var_u8_of_env callE callB]

      refine ⟨fun h => (by dsimp only [env] at h; rw [hSame] at h; cases h), fun h => absurd h (int_ne_of_nat_ne hRoleNe), fun h => ?_⟩
      cases h with
      | inl h => exact absurd h (int_not_gt_of_le hRoleLe)
      | inr h => cases h with
        | inl h => subst hStatusNat; exact absurd h (int_not_gt_of_le (Nat.zero_le 2))
        | inr h => cases h with
          | inl h => exact absurd h (int_not_gt_of_le hKindLe)
          | inr h => exact absurd h (int_not_gt_of_le hCallLe)
    | inr h64 =>
      rw [isLitU8_sound h64 env]; rw [← hMap]; dsimp only [Spec.botDispatchContract, Helpers.u8Val]; rw [int_eval_var_u8_of_env statusE statusB, int_eval_var_u8_of_env roleE roleB,
        int_eval_var_u8_of_env kindE kindB, int_eval_var_u8_of_env callE callB]

      refine ⟨fun h => (by dsimp only [env] at h; rw [hSame] at h; cases h), fun h => absurd h (int_ne_of_nat_ne hRoleNe), fun h => ?_⟩
      cases h with
      | inl h => exact absurd h (int_not_gt_of_le hRoleLe)
      | inr h => cases h with
        | inl h => subst hStatusNat; exact absurd h (int_not_gt_of_le (Nat.zero_le 2))
        | inr h => cases h with
          | inl h => exact absurd h (int_not_gt_of_le hKindLe)
          | inr h => exact absurd h (int_not_gt_of_le hCallLe)
theorem pred1_post (args : List Val) (pc : SymBool) (rv : SymVal)
    (hValid : ValidEntryArgs Captured.body_1 args) (hpc : pc.eval (envOfList args) = true) (hp : pred1 pc rv = true) :
    Spec.terminalRegistrationContract.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩ := by
  let env := envOfList args
  have hTys : bodyParamTys Captured.body_1 = [.bool, .bool, .bool, .int .i8 false, .bool, .bool] := rfl; have hMap : List.map (SymVal.eval env) (mkSymArgs 0 (bodyParamTys Captured.body_1)) = args := mkSymArgs_eval_envOfList hValid rfl
  rw [hTys] at hMap; dsimp only [mkSymArgs, List.map, SymVal.eval] at hMap
  dsimp only [pred1] at hp; rw [bool_or_eq_true_iff] at hp
  cases hp with
  | inl hn =>
    let ⟨n, hr, hri, hc⟩ := closedNegativeU8_of_pred (env := env) hn; rw [hr]; rw [← hMap]; dsimp only [Spec.terminalRegistrationContract, Helpers.u8Val]; rw [hri]; exact ⟨fun _ => hc.1, fun _ => hc, fun _ => hc⟩
  | inr hp1 =>
    let ⟨roleN, roleB, roleE⟩ := env_u8_at (i := 3) hValid rfl; let ⟨sameB, sameE⟩ := env_bool_at (i := 2) hValid rfl; have hAnd2 := bool_and_left hp1; have hAnd1 := bool_and_left hAnd2; have hLit := bool_and_left hAnd1; have hSame := atomBool_eval_of_hasAtom (bool_and_right hAnd1) hpc sameE; have hRoleLe := atomLeU8_of_hasAtom (bool_and_right hAnd2) hpc roleE roleB (by decide); have hRoleNe := atomNeU8_of_hasAtom (bool_and_right hp1) hpc roleE roleB (by decide); rw [isLitU8_sound hLit env]; rw [← hMap]; dsimp only [Spec.terminalRegistrationContract, Helpers.u8Val]; rw [int_eval_var_u8_of_env roleE roleB];
    refine ⟨fun h => (by dsimp only [env] at h; rw [hSame] at h; cases h), fun h => absurd h (int_ne_of_nat_ne hRoleNe), fun h => absurd h (int_not_gt_of_le hRoleLe)⟩
theorem pred2_post (args : List Val) (pc : SymBool) (rv : SymVal)
    (hValid : ValidEntryArgs Captured.body_2 args) (hpc : pc.eval (envOfList args) = true) (hp : pred2 pc rv = true) :
    Spec.personalTerminalCmdContract.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩ := by
  let env := envOfList args
  have hTys : bodyParamTys Captured.body_2 = [.bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool, .int .i8 false, .bool, .bool, .int .i8 false, .int .i8 false, .bool] := rfl; have hMap : List.map (SymVal.eval env) (mkSymArgs 0 (bodyParamTys Captured.body_2)) = args := mkSymArgs_eval_envOfList hValid rfl
  rw [hTys] at hMap; dsimp only [mkSymArgs, List.map, SymVal.eval] at hMap
  dsimp only [pred2] at hp; rw [bool_or_eq_true_iff] at hp
  cases hp with
  | inl hn =>
    let ⟨n, hr, hri, hc⟩ := closedNegativeU8_of_pred (env := env) hn; rw [hr]; rw [← hMap]; dsimp only [Spec.personalTerminalCmdContract, Helpers.u8Val]; rw [hri]; exact ⟨fun _ => hc.1, fun _ => hc, fun _ => hc⟩
  | inr hp2 =>
    let ⟨roleN, roleB, roleE⟩ := env_u8_at (i := 12) hValid rfl; let ⟨actN, actB, actE⟩ := env_u8_at (i := 13) hValid rfl; let ⟨sameB, sameE⟩ := env_bool_at (i := 4) hValid rfl; let ⟨botB, botE⟩ := env_bool_at (i := 5) hValid rfl; let ⟨ownerB, ownerE⟩ := env_bool_at (i := 11) hValid rfl; have hAnd3 := bool_and_left hp2; have hAnd2 := bool_and_left hAnd3; have hAnd1 := bool_and_left hAnd2; have hLit := bool_and_left hAnd1; have hSame := atomBool_eval_of_hasAtom (bool_and_right hAnd1) hpc sameE; have hRoleLe := atomLeU8_of_hasAtom (bool_and_right hAnd2) hpc roleE roleB (by decide); have hActLe := atomLeU8_of_hasAtom (bool_and_right hAnd3) hpc actE actB (by decide); have hOrB := bool_and_right hp2; have hAccess : (SymBool.var 5).eval env = true ∨ (SymBool.var 11).eval env = true ∨ actN ≠ 0 := by
      cases (bool_or_eq_true_iff _ _).mp hOrB with
      | inl hAB =>
        cases (bool_or_eq_true_iff _ _).mp hAB with
        | inl h => exact Or.inl (atomBool_eval_of_hasAtom h hpc botE)
        | inr h => exact Or.inr (Or.inl (atomBool_eval_of_hasAtom h hpc ownerE))
      | inr h => exact Or.inr (Or.inr (atomNeU8_of_hasAtom h hpc actE actB (by decide)))
    rw [bool_or_eq_true_iff] at hLit; cases hLit with
    | inl h0 =>
      rw [isLitU8_sound h0 env]; rw [← hMap]; dsimp only [Spec.personalTerminalCmdContract, Helpers.u8Val]; rw [int_eval_var_u8_of_env roleE roleB, int_eval_var_u8_of_env actE actB];
      refine ⟨fun h => (by dsimp only [env] at h; rw [hSame] at h; cases h), fun ⟨hBotF, hOwnF, hAct0⟩ => ?_, fun h => (by cases h with | inl h => exact absurd h (int_not_gt_of_le hRoleLe) | inr h => exact absurd h (int_not_gt_of_le hActLe))⟩
      dsimp only [env] at hBotF hOwnF
      cases hAccess with
      | inl hB => rw [hB] at hBotF; cases hBotF
      | inr h2 => cases h2 with
        | inl hO => rw [hO] at hOwnF; cases hOwnF
        | inr hAN => exact absurd (Int.ofNat.inj hAct0) hAN
    | inr h65 =>
      rw [isLitU8_sound h65 env]; rw [← hMap]; dsimp only [Spec.personalTerminalCmdContract, Helpers.u8Val]; rw [int_eval_var_u8_of_env roleE roleB, int_eval_var_u8_of_env actE actB];
      refine ⟨fun h => (by dsimp only [env] at h; rw [hSame] at h; cases h), fun ⟨hBotF, hOwnF, hAct0⟩ => ?_, fun h => (by cases h with | inl h => exact absurd h (int_not_gt_of_le hRoleLe) | inr h => exact absurd h (int_not_gt_of_le hActLe))⟩
      dsimp only [env] at hBotF hOwnF
      cases hAccess with
      | inl hB => rw [hB] at hBotF; cases hBotF
      | inr h2 => cases h2 with
        | inl hO => rw [hO] at hOwnF; cases hOwnF
        | inr hAN => exact absurd (Int.ofNat.inj hAct0) hAN
theorem pred3_post (args : List Val) (pc : SymBool) (rv : SymVal)
    (hValid : ValidEntryArgs Captured.body_3 args) (hpc : pc.eval (envOfList args) = true) (hp : pred3 pc rv = true) :
    Spec.workerNodeCmdContract.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩ := by
  let env := envOfList args
  have hTys : bodyParamTys Captured.body_3 = [.bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool, .bool, .int .i8 false, .int .i8 false, .bool, .bool, .bool, .int .i8 false, .bool] := rfl; have hMap : List.map (SymVal.eval env) (mkSymArgs 0 (bodyParamTys Captured.body_3)) = args := mkSymArgs_eval_envOfList hValid rfl
  rw [hTys] at hMap; dsimp only [mkSymArgs, List.map, SymVal.eval] at hMap
  dsimp only [pred3] at hp; rw [bool_or_eq_true_iff] at hp
  cases hp with
  | inl hn =>
    let ⟨n, hr, hri, hc⟩ := closedNegativeU8_of_pred (env := env) hn; rw [hr]; rw [← hMap]; dsimp only [Spec.workerNodeCmdContract, Helpers.u8Val]; rw [hri]; exact ⟨fun _ => hc.1, fun _ => hc, fun _ => hc⟩
  | inr hp3 =>
    let ⟨roleN, roleB, roleE⟩ := env_u8_at (i := 9) hValid rfl; let ⟨actN, actB, actE⟩ := env_u8_at (i := 14) hValid rfl; let ⟨sameB, sameE⟩ := env_bool_at (i := 4) hValid rfl; have hAnd3 := bool_and_left hp3; have hAnd2 := bool_and_left hAnd3; have hAnd1 := bool_and_left hAnd2; have hLit := bool_and_left hAnd1; have hSame := atomBool_eval_of_hasAtom (bool_and_right hAnd1) hpc sameE; have hRoleLe := atomLeU8_of_hasAtom (bool_and_right hAnd2) hpc roleE roleB (by decide); have hRoleNe := atomNeU8_of_hasAtom (bool_and_right hAnd3) hpc roleE roleB (by decide); have hActLe := atomLeU8_of_hasAtom (bool_and_right hp3) hpc actE actB (by decide); rw [bool_or_eq_true_iff] at hLit; cases hLit with
    | inl h0 =>
      rw [isLitU8_sound h0 env]; rw [← hMap]; dsimp only [Spec.workerNodeCmdContract, Helpers.u8Val]; rw [int_eval_var_u8_of_env roleE roleB, int_eval_var_u8_of_env actE actB];
      refine ⟨fun h => (by dsimp only [env] at h; rw [hSame] at h; cases h), fun h => absurd h (int_ne_of_nat_ne hRoleNe), fun h => (by cases h with | inl h => exact absurd h (int_not_gt_of_le hRoleLe) | inr h => exact absurd h (int_not_gt_of_le hActLe))⟩
    | inr h65 =>
      rw [isLitU8_sound h65 env]; rw [← hMap]; dsimp only [Spec.workerNodeCmdContract, Helpers.u8Val]; rw [int_eval_var_u8_of_env roleE roleB, int_eval_var_u8_of_env actE actB];
      refine ⟨fun h => (by dsimp only [env] at h; rw [hSame] at h; cases h), fun h => absurd h (int_ne_of_nat_ne hRoleNe), fun h => (by cases h with | inl h => exact absurd h (int_not_gt_of_le hRoleLe) | inr h => exact absurd h (int_not_gt_of_le hActLe))⟩
theorem pred4_post (args : List Val) (pc : SymBool) (rv : SymVal)
    (hValid : ValidEntryArgs Captured.body_4 args) (hpc : pc.eval (envOfList args) = true) (hp : pred4 pc rv = true) :
    Spec.hermesOpsLiaisonContract.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩ := by
  let env := envOfList args
  have hTys : bodyParamTys Captured.body_4 = [.bool, .bool, .int .i8 false] := rfl; have hMap : List.map (SymVal.eval env) (mkSymArgs 0 (bodyParamTys Captured.body_4)) = args := mkSymArgs_eval_envOfList hValid rfl
  rw [hTys] at hMap; dsimp only [mkSymArgs, List.map, SymVal.eval] at hMap
  let ⟨modeN, modeB, modeE⟩ := env_u8_at (i := 2) hValid rfl; let ⟨adapterB, adapterE⟩ := env_bool_at (i := 0) hValid rfl; let ⟨markerB, markerE⟩ := env_bool_at (i := 1) hValid rfl; dsimp only [pred4] at hp; rw [bool_or_eq_true_iff] at hp
  cases hp with
  | inl hpAB =>
    rw [bool_or_eq_true_iff] at hpAB
    cases hpAB with
    | inl hpA =>
      have hOrB := bool_and_right hpA
      rw [isLitU8_sound (bool_and_left hpA) env]; rw [← hMap]
      dsimp only [Spec.hermesOpsLiaisonContract, Helpers.u8Val]
      rw [int_eval_var_u8_of_env modeE modeB, scalarAsInt_u8 255 (by decide)]
      cases (bool_or_eq_true_iff _ _).mp hOrB with
      | inl h =>
        have hA := atomBool_eval_of_hasAtom h hpc adapterE
        refine ⟨fun _ => rfl,
          fun ⟨h1, _, _⟩ => (by dsimp only [env] at h1; rw [hA] at h1; cases h1),
          fun ⟨h1, _, _⟩ => (by dsimp only [env] at h1; rw [hA] at h1; cases h1)⟩
      | inr h =>
        have hM := atomBool_eval_of_hasAtom h hpc markerE
        refine ⟨fun _ => rfl,
          fun ⟨_, h2, _⟩ => (by dsimp only [env] at h2; rw [hM] at h2; cases h2),
          fun ⟨_, h2, _⟩ => (by dsimp only [env] at h2; rw [hM] at h2; cases h2)⟩
    | inr hpB =>
      have hAnd2 := bool_and_left hpB; have hAnd1 := bool_and_left hAnd2; have hVar := bool_and_left hAnd1; have hA := atomBool_eval_of_hasAtom (bool_and_right hAnd1) hpc adapterE; have hM := atomBool_eval_of_hasAtom (bool_and_right hAnd2) hpc markerE; have hOr := bool_and_right hpB; have hMode : modeN = 1 ∨ modeN = 2 ∨ modeN = 3 := by
        cases (bool_or_eq_true_iff _ _).mp hOr with
        | inl h12 =>
          cases (bool_or_eq_true_iff _ _).mp h12 with
          | inl h => exact Or.inl (atomEqU8_of_hasAtom h hpc modeE modeB (by decide))
          | inr h => exact Or.inr (Or.inl (atomEqU8_of_hasAtom h hpc modeE modeB (by decide)))
        | inr h => exact Or.inr (Or.inr (atomEqU8_of_hasAtom h hpc modeE modeB (by decide)))
      rw [isVarU8_sound hVar env modeE modeB]; rw [← hMap]
      dsimp only [Spec.hermesOpsLiaisonContract, Helpers.u8Val]
      rw [int_eval_var_u8_of_env modeE modeB, scalarAsInt_u8 modeN modeB]
      refine ⟨fun h => (by dsimp only [env] at h; cases h with | inl h1 => rw [hA] at h1; cases h1 | inr h2 => rw [hM] at h2; cases h2),
        fun ⟨_, _, hBad⟩ => ?_, fun _ => rfl⟩
      cases hMode with
      | inl h1 =>
        subst h1
        cases hBad with
        | inl h0 => exact absurd (Int.ofNat.inj h0) (by decide)
        | inr hgt => exact absurd ((int_ofNat_lt_iff 3 1).mp hgt) (by decide)
      | inr h23 =>
        cases h23 with
        | inl h2 =>
          subst h2
          cases hBad with
          | inl h0 => exact absurd (Int.ofNat.inj h0) (by decide)
          | inr hgt => exact absurd ((int_ofNat_lt_iff 3 2).mp hgt) (by decide)
        | inr h3 =>
          subst h3
          cases hBad with
          | inl h0 => exact absurd (Int.ofNat.inj h0) (by decide)
          | inr hgt => exact absurd ((int_ofNat_lt_iff 3 3).mp hgt) (by decide)
  | inr hpC =>
    have hAnd4 := bool_and_left hpC; have hAnd3 := bool_and_left hAnd4; have hAnd2 := bool_and_left hAnd3; have hAnd1 := bool_and_left hAnd2; have h0 := bool_and_left hAnd1; have hA := atomBool_eval_of_hasAtom (bool_and_right hAnd1) hpc adapterE; have hM := atomBool_eval_of_hasAtom (bool_and_right hAnd2) hpc markerE; have hN1 := atomNeU8_of_hasAtom (bool_and_right hAnd3) hpc modeE modeB (by decide); have hN2 := atomNeU8_of_hasAtom (bool_and_right hAnd4) hpc modeE modeB (by decide); have hN3 := atomNeU8_of_hasAtom (bool_and_right hpC) hpc modeE modeB (by decide)
    rw [isLitU8_sound h0 env]; rw [← hMap]
    dsimp only [Spec.hermesOpsLiaisonContract, Helpers.u8Val]
    rw [int_eval_var_u8_of_env modeE modeB, scalarAsInt_u8 0 (by decide)]
    refine ⟨fun h => (by dsimp only [env] at h; cases h with | inl h1 => rw [hA] at h1; cases h1 | inr h2 => rw [hM] at h2; cases h2),
      fun _ => rfl, fun ⟨_, _, hGe1, hLe3⟩ => ?_⟩
    have hGe1N : 1 ≤ modeN := (int_ofNat_le_iff 1 modeN).mp hGe1
    have hLe3N : modeN ≤ 3 := (int_ofNat_le_iff modeN 3).mp hLe3
    cases modeN with
    | zero => exact absurd hGe1N (by decide)
    | succ m1 =>
      cases m1 with
      | zero => exact absurd rfl hN1
      | succ m2 =>
        cases m2 with
        | zero => exact absurd rfl hN2
        | succ m3 =>
          cases m3 with
          | zero => exact absurd rfl hN3
          | succ m4 =>
            exact absurd (Nat.le_trans (Nat.succ_le_succ (Nat.succ_le_succ (Nat.succ_le_succ (Nat.succ_le_succ (Nat.zero_le m4))))) hLe3N) (by decide)
theorem pred5_post (args : List Val) (pc : SymBool) (rv : SymVal)
    (hValid : ValidEntryArgs Captured.body_5 args) (hpc : pc.eval (envOfList args) = true) (hp : pred5 pc rv = true) :
    Spec.searchBroadScanContract.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩ := by
  let env := envOfList args
  have hTys : bodyParamTys Captured.body_5 = [.bool, .bool, .bool, .bool, .bool, .bool, .bool] := rfl; have hMap : List.map (SymVal.eval env) (mkSymArgs 0 (bodyParamTys Captured.body_5)) = args := mkSymArgs_eval_envOfList hValid rfl
  rw [hTys] at hMap; dsimp only [mkSymArgs, List.map, SymVal.eval] at hMap
  dsimp only [pred5] at hp; rw [bool_or_eq_true_iff] at hp
  cases hp with
  | inl h =>
    rw [isLitBool_sound h env, ← hMap]; dsimp only [Spec.searchBroadScanContract]; exact fun _ => rfl
  | inr h =>
    have hB := bool_and_left h; have hA := bool_and_right h
    let ⟨retB, hRet⟩ := isBoolSym_sound hB env
    let ⟨broadB, broadE⟩ := env_bool_at (i := 0) hValid rfl; have hBroad := atomBool_eval_of_hasAtom hA hpc broadE
    rw [hRet, ← hMap]; dsimp only [Spec.searchBroadScanContract]; rw [hBroad]; intro hT; cases hT
set_option maxRecDepth 4096 in
set_option maxHeartbeats 2000000 in
theorem body_0_contract : BodyContractSatisfied Captured.program 0 Captured.body_0 Spec.botDispatchContract :=
  bodyContract_of_checkLeaves rfl rfl rfl rfl pred0_post
theorem body_1_contract : BodyContractSatisfied Captured.program 1 Captured.body_1 Spec.terminalRegistrationContract :=
  bodyContract_of_checkLeaves rfl rfl rfl rfl pred1_post
set_option maxRecDepth 4096 in
set_option maxHeartbeats 2000000 in
theorem body_2_contract : BodyContractSatisfied Captured.program 2 Captured.body_2 Spec.personalTerminalCmdContract :=
  bodyContract_of_checkLeaves rfl rfl rfl rfl pred2_post
set_option maxRecDepth 4096 in
set_option maxHeartbeats 2000000 in
theorem body_3_chk_f : checkBodyLeavesWith Captured.program 3 Captured.body_3
    (setBoolSymArg 5 (mkSymArgs 0 (bodyParamTys Captured.body_3)) false) pred3 = true := rfl
set_option maxRecDepth 4096 in
set_option maxHeartbeats 2000000 in
theorem body_3_chk_tf : checkBodyLeavesWith Captured.program 3 Captured.body_3
    (setBoolSymArg 11 (setBoolSymArg 5 (mkSymArgs 0 (bodyParamTys Captured.body_3)) true) false) pred3 = true := rfl
set_option maxRecDepth 4096 in
set_option maxHeartbeats 2000000 in
theorem body_3_chk_tt : checkBodyLeavesWith Captured.program 3 Captured.body_3
    (setBoolSymArg 11 (setBoolSymArg 5 (mkSymArgs 0 (bodyParamTys Captured.body_3)) true) true) pred3 = true := rfl
theorem body_3_contract : BodyContractSatisfied Captured.program 3 Captured.body_3 Spec.workerNodeCmdContract :=
  bodyContract_of_checkLeavesSplit2 (idx1 := 5) (idx2 := 11) rfl rfl rfl rfl rfl body_3_chk_f body_3_chk_tf body_3_chk_tt pred3_post
theorem body_4_contract : BodyContractSatisfied Captured.program 4 Captured.body_4 Spec.hermesOpsLiaisonContract :=
  bodyContract_of_checkLeaves rfl rfl rfl rfl pred4_post
theorem body_5_contract : BodyContractSatisfied Captured.program 5 Captured.body_5 Spec.searchBroadScanContract :=
  bodyContract_of_checkLeaves rfl rfl rfl rfl pred5_post
theorem body_0_inhabited : ContractPreInhabited Captured.body_0 Spec.botDispatchContract :=
  preInhabited_of_allBoolOrU8 rfl ⟨fun _ => trivial, trivial⟩
theorem body_1_inhabited : ContractPreInhabited Captured.body_1 Spec.terminalRegistrationContract :=
  preInhabited_of_allBoolOrU8 rfl ⟨fun _ => trivial, trivial⟩
theorem body_2_inhabited : ContractPreInhabited Captured.body_2 Spec.personalTerminalCmdContract :=
  preInhabited_of_allBoolOrU8 rfl ⟨fun _ => trivial, trivial⟩
theorem body_3_inhabited : ContractPreInhabited Captured.body_3 Spec.workerNodeCmdContract :=
  preInhabited_of_allBoolOrU8 rfl ⟨fun _ => trivial, trivial⟩
theorem body_4_inhabited : ContractPreInhabited Captured.body_4 Spec.hermesOpsLiaisonContract :=
  preInhabited_of_allBoolOrU8 rfl ⟨fun _ => trivial, trivial⟩
theorem body_5_inhabited : ContractPreInhabited Captured.body_5 Spec.searchBroadScanContract :=
  preInhabited_of_allBoolOrU8 rfl ⟨fun _ => trivial, trivial⟩
public theorem verify : Expected.claim := by
  refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, ?_, ?_⟩
  · intro defId body found
    cases defId with
    | zero =>
      injection found with hb; subst hb; exact bodyVerified_of_contract rfl body_0_contract
    | succ d0 =>
      cases d0 with
      | zero =>
        injection found with hb; subst hb; exact bodyVerified_of_contract rfl body_1_contract
      | succ d1 =>
        cases d1 with
        | zero =>
          injection found with hb; subst hb; exact bodyVerified_of_contract rfl body_2_contract
        | succ d2 =>
          cases d2 with
          | zero =>
            injection found with hb; subst hb; exact bodyVerified_of_contract rfl body_3_contract
          | succ d3 =>
            cases d3 with
            | zero =>
              injection found with hb; subst hb; exact bodyVerified_of_contract rfl body_4_contract
            | succ d4 =>
              cases d4 with
              | zero =>
                injection found with hb; subst hb; exact bodyVerified_of_contract rfl body_5_contract
              | succ _ => cases found
  · refine ⟨rfl, ?_, ?_, ?_, ?_, ?_, ?_, trivial⟩
    · exact ⟨0, Captured.body_0, rfl, rfl, rfl, body_0_contract, fun _ => body_0_inhabited⟩
    · exact ⟨1, Captured.body_1, rfl, rfl, rfl, body_1_contract, fun _ => body_1_inhabited⟩
    · exact ⟨2, Captured.body_2, rfl, rfl, rfl, body_2_contract, fun _ => body_2_inhabited⟩
    · exact ⟨3, Captured.body_3, rfl, rfl, rfl, body_3_contract, fun _ => body_3_inhabited⟩
    · exact ⟨4, Captured.body_4, rfl, rfl, rfl, body_4_contract, fun _ => body_4_inhabited⟩
    · exact ⟨5, Captured.body_5, rfl, rfl, rfl, body_5_contract, fun _ => body_5_inhabited⟩
end Proof
