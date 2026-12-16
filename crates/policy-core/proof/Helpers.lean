module
prelude
public import Init.Data.Nat.Basic
public import Init.Data.BitVec.BasicAux
public import Spec
public import Anneal.InitLemmas
public import Anneal.MirWp
public import Anneal.MirSymExec
public import Anneal.MirSymExecCall
public import Anneal.MirSymExec.SymTree
public import Anneal.PureLift.BvLin
@[expose] public section
namespace Helpers
open Trusted.MirAst Trusted.MirSemantics Anneal.MirWp Anneal.MirTotal
open Anneal.MirSymExec Anneal.MirSymExecCall Anneal.MirSymExec.SymTree Anneal.PureLift.BvLin
def U8_MOD : Nat := Nat.pow 2 8
theorem pow8_lt_pow128 : U8_MOD < Nat.pow 2 128 := by decide
def u8Val (n : Nat) : Val := .scalar ⟨.i8, false, BitVec.ofNat 128 n⟩
theorem nat_lt_u8_toNat (n : Nat) (hn : n < U8_MOD) : (BitVec.ofNat 128 n).toNat < intWidthModulus .i8 := by rw [bv_toNat_ofNat]; exact Nat.lt_of_le_of_lt (Nat.mod_le _ _) hn
theorem u8_ofNat_toNat (n : Nat) (hn : n < U8_MOD) : (BitVec.ofNat 128 n).toNat = n := by rw [bv_toNat_ofNat]; exact Anneal.InitLemmas.nat_mod_eq_of_lt (Nat.lt_trans hn pow8_lt_pow128)
theorem truncateBitsComp_u8_of_lt (n : Nat) (hn : n < U8_MOD) : truncateBitsComp .i8 (BitVec.ofNat 128 n) = BitVec.ofNat 128 n := by rw [truncateBitsComp_eq]; exact truncateBits_of_toNat_lt (nat_lt_u8_toNat n hn)
theorem decodeScalar_u8 (n : Nat) (hn : n < U8_MOD) : decodeScalar ⟨.i8, false, BitVec.ofNat 128 n⟩ = Int.ofNat n := by rw [decodeScalar_unsigned_of_lt (nat_lt_u8_toNat n hn), u8_ofNat_toNat n hn]
theorem u8_of_checkVal {v : Val} (h : checkVal v (.int .i8 false) = true) : ∃ n : Nat, n < U8_MOD ∧ v = u8Val n := by
  let ⟨bits, hv, hTrunc⟩ := checkVal_int_iff.mp h
  refine ⟨bits.toNat, ?_, ?_⟩
  · have hEq : (truncateBits .i8 bits).toNat = bits.toNat := congrArg BitVec.toNat hTrunc
    rw [toNat_truncateBits] at hEq; rw [← hEq]; exact Nat.mod_lt _ (by decide)
  · rw [hv]; dsimp only [u8Val]; rw [bv_ofNat_toNat]
def bodyParamTys (body : Body) : List MirTy := (body.locals.drop 1).take body.argumentCount
def allBoolOrU8 : List MirTy → Bool | [] => true | .bool :: tys => allBoolOrU8 tys | .int .i8 false :: tys => allBoolOrU8 tys | _ => false
def mkSymArgs (start : Nat) : List MirTy → List SymVal | [] => [] | .bool :: tys => .bool (.var start) :: mkSymArgs (start + 1) tys | .int w s :: tys => .scalar (.var start w s) :: mkSymArgs (start + 1) tys | _ :: tys => .conc .unit :: mkSymArgs (start + 1) tys
noncomputable def envOfList (vs : List Val) : SymEnv :=
  fun i => (Trusted.MirSemantics.getElem? vs i).getD .unit
theorem envOfList_drop_prefix (pad args : List Val) (i : Nat) : envOfList (pad ++ args) (pad.length + i) = envOfList args i := by
  induction pad with
  | nil => simp [envOfList]
  | cons x xs ih => simpa [envOfList, Trusted.MirSemantics.getElem?, Nat.succ_add] using ih
theorem mkSymArgs_eval_envOfList_shift (pad : List Val) {tys args} : checkArgsMatch args tys = true → allBoolOrU8 tys = true → (mkSymArgs pad.length tys).map (SymVal.eval (envOfList (pad ++ args))) = args := by
  induction tys generalizing pad args with
  | nil => intro hValid _; have hz := checkArgsMatch_nil_iff.mp hValid; subst hz; rfl
  | cons ty tys ih =>
    intro hValid hall
    let ⟨v, rest, hEq, hv, hrest⟩ := checkArgsMatch_cons_iff.mp hValid
    subst hEq
    cases ty with
    | bool =>
      let ⟨b, hb⟩ := checkVal_bool_iff.mp hv; subst hb
      have hLook : envOfList (pad ++ Val.bool b :: rest) pad.length = Val.bool b :=
        envOfList_drop_prefix pad (Val.bool b :: rest) 0
      have hHead : SymVal.eval (envOfList (pad ++ Val.bool b :: rest)) (.bool (.var pad.length)) = Val.bool b := by dsimp [SymVal.eval, SymBool.eval]; rw [hLook]
      have hTail0 := ih (pad ++ [Val.bool b]) hrest hall
      have hLen : (pad ++ [Val.bool b]).length = pad.length + 1 := by simp
      have hTail : (mkSymArgs (pad.length + 1) tys).map (SymVal.eval (envOfList (pad ++ Val.bool b :: rest))) = rest := by simpa [hLen, List.append_assoc] using hTail0
      rw [mkSymArgs, List.map, hHead, hTail]
    | int w s =>
      cases w with
      | i8 =>
        cases s with
        | false =>
          let ⟨n, hn, hv8⟩ := u8_of_checkVal hv; subst hv8
          have hLook : envOfList (pad ++ u8Val n :: rest) pad.length = u8Val n :=
            envOfList_drop_prefix pad (u8Val n :: rest) 0
          have hHead : SymVal.eval (envOfList (pad ++ u8Val n :: rest)) (.scalar (.var pad.length .i8 false)) = u8Val n := by
            dsimp only [SymVal.eval, SymScalar.eval]
            rw [hLook]
            dsimp only [u8Val]
            rw [truncateBitsComp_u8_of_lt n hn]
          have hTail0 := ih (pad ++ [u8Val n]) hrest hall
          have hLen : (pad ++ [u8Val n]).length = pad.length + 1 := by simp
          have hTail : (mkSymArgs (pad.length + 1) tys).map (SymVal.eval (envOfList (pad ++ u8Val n :: rest))) = rest := by simpa [hLen, List.append_assoc] using hTail0
          rw [mkSymArgs, List.map, hHead, hTail]
        | true => cases hall
      | i16 | i32 | i64 | i128 | isize => cases hall
    | _ => simp [allBoolOrU8] at hall
theorem mkSymArgs_eval_envOfList {tys args} (hValid : checkArgsMatch args tys = true) (hall : allBoolOrU8 tys = true) : (mkSymArgs 0 tys).map (SymVal.eval (envOfList args)) = args := by simpa using mkSymArgs_eval_envOfList_shift ([] : List Val) hValid hall
def defaultVal : MirTy → Val | .bool => .bool false | .int w s => .scalar ⟨w, s, BitVec.ofNat 128 0⟩ | _ => .unit
theorem checkArgsMatch_default {tys : List MirTy} (hall : allBoolOrU8 tys = true) : checkArgsMatch (tys.map defaultVal) tys = true := by
  induction tys with
  | nil => rfl
  | cons ty tys ih =>
    cases ty with
    | bool =>
      exact checkArgsMatch_cons_iff.mpr ⟨.bool false, tys.map defaultVal, rfl,
        checkVal_bool_iff.mpr ⟨false, rfl⟩, ih hall⟩
    | int w s =>
      cases w with
      | i8 =>
        cases s with
        | false =>
          exact checkArgsMatch_cons_iff.mpr ⟨u8Val 0, tys.map defaultVal, rfl,
            checkVal_scalar_of_toNat_lt (nat_lt_u8_toNat 0 (by decide)), ih hall⟩
        | true => cases hall
      | i16 | i32 | i64 | i128 | isize => cases hall
    | _ => simp [allBoolOrU8] at hall
theorem preInhabited_of_allBoolOrU8 {body : Body} {c : FnContract} (hall : allBoolOrU8 (bodyParamTys body) = true) (hPre : c.effectiveBehaviorPre body.isUnsafe { args := (bodyParamTys body).map defaultVal }) :
    ContractPreInhabited body c :=
  ⟨(bodyParamTys body).map defaultVal, checkArgsMatch_default hall, hPre⟩
theorem peel_bool {v : Val} (h : checkVal v .bool = true) : ∃ b, v = .bool b := checkVal_bool_iff.mp h
theorem peel_u8 {v : Val} (h : checkVal v (.int .i8 false) = true) : ∃ n, n < U8_MOD ∧ v = u8Val n := u8_of_checkVal h
theorem peel_bool3 {a b c : Val} (ha : checkVal a .bool = true) (hb : checkVal b .bool = true) (hc : checkVal c .bool = true) : ∃ x y z, a = .bool x ∧ b = .bool y ∧ c = .bool z := by
  let ⟨x,hx⟩ := peel_bool ha; let ⟨y,hy⟩ := peel_bool hb; let ⟨z,hz⟩ := peel_bool hc
  exact ⟨x,y,z,hx,hy,hz⟩
theorem listAll_sound {α : Type} {xs : List α} {f : α → Bool} {x : α} (hAll : xs.all f = true) (hMem : x ∈ xs) : f x = true := by
  induction xs with
  | nil => cases hMem
  | cons hd tl ih =>
    dsimp only [List.all] at hAll
    cases hMem with
    | head _ => exact Anneal.InitLemmas.bool_and_left hAll
    | tail _ hT => exact ih (Anneal.InitLemmas.bool_and_right hAll) hT
def setBoolSymArg : Nat → List SymVal → Bool → List SymVal
  | 0, _ :: rest, b => .bool (.lit b) :: rest
  | n + 1, x :: rest, b => x :: setBoolSymArg n rest b
  | _, [], _ => []
theorem setBoolSymArg_eval {env : SymEnv} {idx : Nat} {xs : List SymVal} {args : List Val} {b : Bool}
    (hMap : xs.map (SymVal.eval env) = args)
    (hArg : Trusted.MirSemantics.getElem? args idx = some (.bool b)) :
    (setBoolSymArg idx xs b).map (SymVal.eval env) = args := by
  induction idx generalizing xs args with
  | zero =>
    cases xs with
    | nil =>
      subst hMap
      cases hArg
    | cons x rest =>
      cases args with
      | nil => cases hMap
      | cons a tail =>
        injection hArg with ha
        subst ha
        dsimp only [List.map] at hMap
        injection hMap with _ htail
        dsimp only [setBoolSymArg, List.map, SymVal.eval, SymBool.eval]
        rw [htail]
  | succ j ih =>
    cases xs with
    | nil =>
      subst hMap
      cases hArg
    | cons x rest =>
      cases args with
      | nil => cases hMap
      | cons a tail =>
        dsimp only [List.map] at hMap
        injection hMap with hx htail
        dsimp only [setBoolSymArg, List.map]
        rw [hx, ih htail hArg]
theorem checkArgsMatch_bool_at {args : List Val} {tys : List MirTy} {i : Nat}
    (hValid : checkArgsMatch args tys = true)
    (hty : Trusted.MirSemantics.getElem? tys i = some .bool) :
    ∃ b, Trusted.MirSemantics.getElem? args i = some (.bool b) := by
  induction tys generalizing args i with
  | nil => cases i <;> cases hty
  | cons ty tys ih =>
    cases args with
    | nil => cases hValid
    | cons v rest =>
      have hv := Anneal.InitLemmas.bool_and_left hValid
      have hrest := Anneal.InitLemmas.bool_and_right hValid
      cases i with
      | zero =>
        injection hty with htyeq
        subst htyeq
        let ⟨b, hb⟩ := peel_bool hv
        exact ⟨b, by rw [hb]; rfl⟩
      | succ j => exact ih (args := rest) hrest hty
noncomputable def checkBodyLeavesWith (p : Program) (defId : DefId) (body : Body) (argsT : List SymVal) (pred : SymBool → SymVal → Bool) : Bool :=
  match symProgRunPaths (entryProgForBody p defId) 160
    (symProgEntry defId body argsT) false with
  | some leaves => leaves.all (fun lf => lf.conds.isEmpty && pred lf.pathCond lf.retVal)
  | none => false
theorem bodyContract_at_args_of_checkLeavesWith {p : Program} {defId : DefId} {body : Body} {args : List Val} {argsT : List SymVal} {c : FnContract} {pred : SymBool → SymVal → Bool}
    (hBody : Trusted.MirSemantics.getElem? p.bodies defId = some body) (hAdm : BodyStaticAdmitted p body = true)
    (hChk : checkBodyLeavesWith p defId body argsT pred = true) (hValid : ValidEntryArgs body args)
    (hMap : argsT.map (SymVal.eval (envOfList args)) = args)
    (hPred : ∀ args pc rv, ValidEntryArgs body args → pc.eval (envOfList args) = true → pred pc rv = true → c.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩) :
    (c.effectiveSafetyPre body.isUnsafe { args := args } → WellFormed (entryProgForBody p defId) { args := args }) ∧
    (c.effectiveBehaviorPre body.isUnsafe { args := args } →
      (∀ out : TerminalOut, Behavior (entryProgForBody p defId) { args := args } out → contractTerminalOutSatisfied c { args := args } out) ∧
      (c.effects.terminates = true → ¬ Diverges (entryProgForBody p defId) { args := args })) := by
  unfold checkBodyLeavesWith at hChk
  cases hPaths : symProgRunPaths (entryProgForBody p defId) 160
    (symProgEntry defId body argsT) false with
  | none => rw [hPaths] at hChk; cases hChk
  | some leaves =>
    rw [hPaths] at hChk
    let env := envOfList args
    have hConds : ∀ lf, lf ∈ leaves → lf.pathCond.eval env = true → condsHold env lf.conds = true := by
      intro lf hMem _
      have hLeaf := listAll_sound hChk hMem
      have hEmpty : lf.conds.isEmpty = true := Anneal.InitLemmas.bool_and_left hLeaf
      cases cs : lf.conds with
      | nil => rfl
      | cons c cs => rw [cs] at hEmpty; cases hEmpty
    let ⟨k, hExecSt⟩ := symProgRunPaths_sound hPaths env hConds
    have hInit := initState_entryProgForBody hBody hAdm hValid
    have hEntryState := symProgEntry_toState defId body argsT env
    rw [hMap] at hEntryState
    have hExecProg : execProg (entryProgForBody p defId) k { args := args }
        (fun o => ∃ lf, lf ∈ leaves ∧ lf.pathCond.eval env = true ∧
          o = .returned ⟨lf.retVal.eval env, ⟨[]⟩⟩) := by unfold execProg; rw [hInit, ← hEntryState]; exact hExecSt
    let ⟨hSat, hNDiv, _, _, _⟩ := wellFormed_and_spec_of_wp (entryProgForBody p defId)
      { args := args } k _ (wpProg_of_execProg hExecProg)
    refine ⟨fun _ => hSat.1, fun _ => ⟨fun out hOut => ?_, fun _ => hNDiv⟩⟩
    let ⟨lf, hMem, hPc, hOutEq⟩ := hSat.2 out hOut
    subst hOutEq
    exact hPred args lf.pathCond lf.retVal hValid hPc
      (Anneal.InitLemmas.bool_and_right (listAll_sound (xs := leaves)
        (f := fun lf => lf.conds.isEmpty && pred lf.pathCond lf.retVal) (x := lf) hChk hMem))
noncomputable def checkBodyLeaves (p : Program) (defId : DefId) (body : Body) (pred : SymBool → SymVal → Bool) : Bool :=
  checkBodyLeavesWith p defId body (mkSymArgs 0 (bodyParamTys body)) pred
theorem bodyContract_of_checkLeaves {p : Program} {defId : DefId} {body : Body} {c : FnContract} {pred : SymBool → SymVal → Bool}
    (hBody : Trusted.MirSemantics.getElem? p.bodies defId = some body) (hAdm : BodyStaticAdmitted p body = true)
    (hChk : checkBodyLeaves p defId body pred = true) (hTypes : allBoolOrU8 (bodyParamTys body) = true)
    (hPred : ∀ args pc rv, ValidEntryArgs body args → pc.eval (envOfList args) = true → pred pc rv = true → c.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩) :
    BodyContractSatisfied p defId body c :=
  ⟨hBody, hAdm, fun args hValid => bodyContract_at_args_of_checkLeavesWith hBody hAdm hChk hValid (mkSymArgs_eval_envOfList hValid hTypes) hPred⟩
theorem bodyContract_of_checkLeavesSplit2 {p : Program} {defId : DefId} {body : Body} {c : FnContract} {pred : SymBool → SymVal → Bool}
    {idx1 idx2 : Nat}
    (hBody : Trusted.MirSemantics.getElem? p.bodies defId = some body)
    (hAdm : BodyStaticAdmitted p body = true)
    (hAll : allBoolOrU8 (bodyParamTys body) = true)
    (hIdx1 : Trusted.MirSemantics.getElem? (bodyParamTys body) idx1 = some .bool)
    (hIdx2 : Trusted.MirSemantics.getElem? (bodyParamTys body) idx2 = some .bool)
    (hChkF : checkBodyLeavesWith p defId body (setBoolSymArg idx1 (mkSymArgs 0 (bodyParamTys body)) false) pred = true)
    (hChkTF : checkBodyLeavesWith p defId body (setBoolSymArg idx2 (setBoolSymArg idx1 (mkSymArgs 0 (bodyParamTys body)) true) false) pred = true)
    (hChkTT : checkBodyLeavesWith p defId body (setBoolSymArg idx2 (setBoolSymArg idx1 (mkSymArgs 0 (bodyParamTys body)) true) true) pred = true)
    (hPred : ∀ args pc rv, ValidEntryArgs body args → pc.eval (envOfList args) = true → pred pc rv = true → c.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩) :
    BodyContractSatisfied p defId body c := by
  refine ⟨hBody, hAdm, fun args hValid => ?_⟩
  let env := envOfList args
  let ⟨b1, hb1⟩ := checkArgsMatch_bool_at (args := args) (tys := bodyParamTys body) (i := idx1) hValid hIdx1
  have hBase : (mkSymArgs 0 (bodyParamTys body)).map (SymVal.eval env) = args :=
    mkSymArgs_eval_envOfList hValid hAll
  cases b1 with
  | false =>
    exact bodyContract_at_args_of_checkLeavesWith hBody hAdm hChkF hValid (setBoolSymArg_eval hBase hb1) hPred
  | true =>
    have hMap1 : (setBoolSymArg idx1 (mkSymArgs 0 (bodyParamTys body)) true).map (SymVal.eval env) = args :=
      setBoolSymArg_eval hBase hb1
    let ⟨b2, hb2⟩ := checkArgsMatch_bool_at (args := args) (tys := bodyParamTys body) (i := idx2) hValid hIdx2
    cases b2 with
    | false =>
      exact bodyContract_at_args_of_checkLeavesWith hBody hAdm hChkTF hValid (setBoolSymArg_eval hMap1 hb2) hPred
    | true =>
      exact bodyContract_at_args_of_checkLeavesWith hBody hAdm hChkTT hValid (setBoolSymArg_eval hMap1 hb2) hPred
theorem bodyVerified_of_contract {p : Program} {defId : DefId} {body : Body} {c : FnContract} {safetyPre : List Val → Prop} (hSafe : body.isUnsafe = false) (hC : BodyContractSatisfied p defId body c) : BodyVerified p defId body safetyPre := by
  refine ⟨hC.1, hC.2.1, fun args hValid _ => ?_⟩
  exact (hC.2.2 args hValid).1 (fun hUnsafe => by rw [hSafe] at hUnsafe; cases hUnsafe)
end Helpers
end
