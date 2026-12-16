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
noncomputable def checkBodyLeaves (p : Program) (defId : DefId) (body : Body) (pred : SymBool → SymVal → Bool) : Bool :=
  match symProgRunPaths (entryProgForBody p defId) 256
    (symProgEntry defId body (mkSymArgs 0 (bodyParamTys body))) false with
  | some leaves => leaves.all (fun lf => lf.conds.isEmpty && pred lf.pathCond lf.retVal)
  | none => false
theorem bodyContract_of_checkLeaves {p : Program} {defId : DefId} {body : Body} {c : FnContract} {pred : SymBool → SymVal → Bool} (hBody : Trusted.MirSemantics.getElem? p.bodies defId = some body) (hAdm : BodyStaticAdmitted p body = true) (hChk : checkBodyLeaves p defId body pred = true) (hTypes : allBoolOrU8 (bodyParamTys body) = true) (hPred : ∀ args pc rv, ValidEntryArgs body args → pc.eval (envOfList args) = true → pred pc rv = true → c.postReturn { args := args } ⟨rv.eval (envOfList args), ⟨[]⟩⟩) :
    BodyContractSatisfied p defId body c := by
  unfold checkBodyLeaves at hChk
  cases hPaths : symProgRunPaths (entryProgForBody p defId) 256
    (symProgEntry defId body (mkSymArgs 0 (bodyParamTys body))) false with
  | none => rw [hPaths] at hChk; cases hChk
  | some leaves =>
    rw [hPaths] at hChk
    refine ⟨hBody, hAdm, fun args hValid => ?_⟩
    let env := envOfList args
    have hMap : (mkSymArgs 0 (bodyParamTys body)).map (SymVal.eval env) = args :=
      mkSymArgs_eval_envOfList hValid hTypes
    have hArgsSym : ValidEntryArgs body ((mkSymArgs 0 (bodyParamTys body)).map (SymVal.eval env)) := by rw [hMap]; exact hValid
    have hConds : ∀ lf, lf ∈ leaves → lf.pathCond.eval env = true → condsHold env lf.conds = true := by
      intro lf hMem _
      have hLeaf := listAll_sound hChk hMem
      have hEmpty : lf.conds.isEmpty = true := Anneal.InitLemmas.bool_and_left hLeaf
      cases cs : lf.conds with
      | nil => rfl
      | cons c cs => rw [cs] at hEmpty; cases hEmpty
    let ⟨k, hExecSt⟩ := symProgRunPaths_sound hPaths env hConds
    have hInit := initState_entryProgForBody hBody hAdm hValid
    have hEntryState := symProgEntry_toState defId body (mkSymArgs 0 (bodyParamTys body)) env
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
      (Anneal.InitLemmas.bool_and_right (listAll_sound hChk hMem))
theorem bodyVerified_of_contract {p : Program} {defId : DefId} {body : Body} {c : FnContract} {safetyPre : List Val → Prop} (hSafe : body.isUnsafe = false) (hC : BodyContractSatisfied p defId body c) : BodyVerified p defId body safetyPre := by
  refine ⟨hC.1, hC.2.1, fun args hValid _ => ?_⟩
  exact (hC.2.2 args hValid).1 (fun hUnsafe => by rw [hSafe] at hUnsafe; cases hUnsafe)
def hasAtom (pc : SymBool) (atom : SymBool → Bool) : Bool :=
  atom pc || match pc with
  | .bin .bitAnd l r => hasAtom l atom || hasAtom r atom
  | _ => false
theorem hasAtom_sound {pc : SymBool} {atom : SymBool → Bool} {env : SymEnv} (h : hasAtom pc atom = true) (hev : pc.eval env = true) : ∃ sub, atom sub = true ∧ sub.eval env = true := by
  induction pc with
  | lit b => exact ⟨.lit b, by simpa [hasAtom] using h, hev⟩
  | var i => exact ⟨.var i, by simpa [hasAtom] using h, hev⟩
  | not a ih =>
    cases ha : atom (.not a) with
    | true => exact ⟨.not a, ha, hev⟩
    | false =>
      have hf : hasAtom (.not a) atom = atom (.not a) := by dsimp [hasAtom]; cases atom (.not a) <;> rfl
      rw [hf, ha] at h; cases h
  | bin op l r ihl ihr =>
    cases op with
    | bitAnd =>
      cases ha : atom (.bin .bitAnd l r) with
      | true => exact ⟨.bin .bitAnd l r, ha, hev⟩
      | false =>
        dsimp only [SymBool.eval, evalBinOpComp] at hev
        have hl : l.eval env = true := Anneal.InitLemmas.bool_and_left hev
        have hr : r.eval env = true := Anneal.InitLemmas.bool_and_right hev
        have hh : hasAtom l atom || hasAtom r atom = true := by simpa [hasAtom, ha] using h
        cases hlft : hasAtom l atom with
        | true => exact ihl hlft hl
        | false => rw [hlft] at hh; exact ihr (by simpa using hh) hr
    | _ =>
      rename_i op
      cases ha : atom (.bin op l r) with
      | true => exact ⟨.bin op l r, ha, hev⟩
      | false =>
        have hf : hasAtom (.bin op l r) atom = atom (.bin op l r) := by dsimp [hasAtom]; cases atom (.bin op l r) <;> rfl
        rw [hf, ha] at h; cases h
  | cmp op l r => exact ⟨.cmp op l r, by simpa [hasAtom] using h, hev⟩
def atomBool (idx : Nat) (val : Bool) : SymBool → Bool | .var i => val && decide (i = idx) | .not (.var i) => (!val) && decide (i = idx) | .not (.not (.var i)) => val && decide (i = idx) | _ => false
theorem atomBool_sound {sub : SymBool} {env : SymEnv} {idx : Nat} {val b : Bool} (ha : atomBool idx val sub = true) (he : sub.eval env = true) (hEnv : env idx = Val.bool b) : b = val := by
  match sub with
  | .var i =>
    dsimp only [atomBool] at ha; have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha); subst hi
    cases b <;> cases val <;> simp [SymBool.eval] at ha he hEnv ⊢
  | .not (.var i) =>
    dsimp only [atomBool] at ha; have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha); subst hi
    cases b <;> cases val <;> simp [SymBool.eval] at ha he hEnv ⊢
  | .not (.not (.var i)) =>
    dsimp only [atomBool] at ha; have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha); subst hi
    cases b <;> cases val <;> simp [SymBool.eval] at ha he hEnv ⊢
  | _ => simp [atomBool] at ha
def atomEqU8 (idx k : Nat) : SymBool → Bool | .cmp .eq (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) => decide (i = idx) && decide (bits.toNat = k) | .not (.cmp .ne (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) => decide (i = idx) && decide (bits.toNat = k) | _ => false
def atomNeU8 (idx k : Nat) : SymBool → Bool | .cmp .ne (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) => decide (i = idx) && decide (bits.toNat = k) | .not (.cmp .eq (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) => decide (i = idx) && decide (bits.toNat = k) | _ => false
def atomLeU8 (idx k : Nat) : SymBool → Bool | .cmp .le (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) => decide (i = idx) && decide (bits.toNat = k) | .not (.cmp .gt (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) => decide (i = idx) && decide (bits.toNat = k) | _ => false
theorem bits_eq_ofNat_of_toNat {bits : BitVec 128} {k : Nat} (h : bits.toNat = k) : bits = BitVec.ofNat 128 k := by rw [← h, bv_ofNat_toNat bits]
theorem eval_cmp_eq_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .eq (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = (Int.ofNat n == Int.ofNat k) := by
  dsimp [SymBool.eval, SymScalar.eval, u8Val]
  rw [hEnv, truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem eval_cmp_ne_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .ne (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = (Int.ofNat n != Int.ofNat k) := by
  dsimp [SymBool.eval, SymScalar.eval, u8Val]
  rw [hEnv, truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).2.1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem eval_cmp_le_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .le (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = decide (Int.ofNat n ≤ Int.ofNat k) := by
  dsimp [SymBool.eval, SymScalar.eval, u8Val]
  rw [hEnv, truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).2.2.2.1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem eval_cmp_gt_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .gt (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = decide (Int.ofNat n > Int.ofNat k) := by
  dsimp [SymBool.eval, SymScalar.eval, u8Val]
  rw [hEnv, truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).2.2.2.2.1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem atomEqU8_sound {sub : SymBool} {env : SymEnv} {idx k n : Nat} (ha : atomEqU8 idx k sub = true) (he : sub.eval env = true) (hEnv : env idx = u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n = k := by
  match sub with
  | .cmp .eq (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) =>
    dsimp only [atomEqU8] at ha
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    rw [eval_cmp_eq_u8 hEnv hn hk] at he
    exact Int.ofNat.inj (Anneal.MirSymExec.int_beq_iff_eq.mp he)
  | .not (.cmp .ne (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) =>
    dsimp only [atomEqU8] at ha
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    by_contra hne; have hni : ¬ Int.ofNat n = Int.ofNat k := fun h => hne (Int.ofNat.inj h)
    dsimp only [SymBool.eval] at he; rw [eval_cmp_ne_u8 hEnv hn hk] at he
    simp [Anneal.MirSymExec.int_beq_iff_eq, hni] at he
  | _ => simp [atomEqU8] at ha
theorem atomNeU8_sound {sub : SymBool} {env : SymEnv} {idx k n : Nat} (ha : atomNeU8 idx k sub = true) (he : sub.eval env = true) (hEnv : env idx = u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n ≠ k := by
  match sub with
  | .cmp .ne (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) =>
    dsimp only [atomNeU8] at ha
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    intro hnk; subst hnk; rw [eval_cmp_ne_u8 hEnv hn hk] at he
    simp [Anneal.MirSymExec.int_beq_iff_eq] at he
  | .not (.cmp .eq (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) =>
    dsimp only [atomNeU8] at ha
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    intro hnk; subst hnk; dsimp only [SymBool.eval] at he; rw [eval_cmp_eq_u8 hEnv hn hk] at he
    simp [Anneal.MirSymExec.int_beq_iff_eq] at he
  | _ => simp [atomNeU8] at ha
theorem atomLeU8_sound {sub : SymBool} {env : SymEnv} {idx k n : Nat} (ha : atomLeU8 idx k sub = true) (he : sub.eval env = true) (hEnv : env idx = u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n ≤ k := by
  match sub with
  | .cmp .le (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) =>
    dsimp only [atomLeU8] at ha
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    rw [eval_cmp_le_u8 hEnv hn hk] at he
    exact (Anneal.InitLemmas.int_ofNat_le_iff).mp (of_decide_eq_true he)
  | .not (.cmp .gt (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) =>
    dsimp only [atomLeU8] at ha
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    by_contra hle; have hlt : k < n := Nat.lt_of_not_ge hle
    have hgt : Int.ofNat n > Int.ofNat k := (Anneal.InitLemmas.int_ofNat_lt_iff).mpr hlt
    dsimp only [SymBool.eval] at he; rw [eval_cmp_gt_u8 hEnv hn hk] at he
    simp [hgt] at he
  | _ => simp [atomLeU8] at ha
def isClosedNegU8 : SymVal → Bool | .scalar (.lit ⟨.i8, false, bits⟩) => decide (1 ≤ bits.toNat) && decide (bits.toNat ≤ 31) | _ => false
def isLitU8 (rv : SymVal) (k : Nat) : Bool :=
  match rv with
  | .scalar (.lit ⟨.i8, false, bits⟩) => decide (bits.toNat = k) && decide (k < U8_MOD)
  | _ => false
def isVarU8 (rv : SymVal) (idx : Nat) : Bool :=
  match rv with
  | .scalar (.var i .i8 false) => decide (i = idx)
  | _ => false
def isLitBool (rv : SymVal) (b : Bool) : Bool :=
  match rv with
  | .bool (.lit x) => decide (x = b)
  | _ => false
theorem isClosedNegU8_sound {rv : SymVal} (h : isClosedNegU8 rv = true) (env : SymEnv) : ∃ n, 1 ≤ n ∧ n ≤ 31 ∧ rv.eval env = u8Val n := by
  match rv with
  | .scalar (.lit ⟨.i8, false, bits⟩) =>
    dsimp only [isClosedNegU8] at h
    have h1 : 1 ≤ bits.toNat := of_decide_eq_true (Anneal.InitLemmas.bool_and_left h)
    have h31 : bits.toNat ≤ 31 := of_decide_eq_true (Anneal.InitLemmas.bool_and_right h)
    refine ⟨bits.toNat, h1, h31, ?_⟩
    have hb : bits = BitVec.ofNat 128 bits.toNat := bits_eq_ofNat_of_toNat rfl
    dsimp only [SymVal.eval, SymScalar.eval]
    rw [hb, truncateBitsComp_u8_of_lt bits.toNat (Nat.lt_of_le_of_lt h31 (by decide : 31 < U8_MOD))]
  | _ => simp [isClosedNegU8] at h
theorem closedNegative_of_range {n : Nat} (h1 : 1 ≤ n) (h31 : n ≤ 31) : Spec.closedNegative (Int.ofNat n) := by
  refine ⟨?_, ?_, ?_⟩
  · intro h; have hn : n = 0 := Int.ofNat.inj h; subst hn; exact Nat.not_succ_le_zero 0 h1
  · intro h; have hn : n = 64 := Int.ofNat.inj h; subst hn
    exact (Nat.not_le_of_gt (by decide : 31 < 64)) h31
  · intro h; have hn : n = 65 := Int.ofNat.inj h; subst hn
    exact (Nat.not_le_of_gt (by decide : 31 < 65)) h31
theorem isClosedNegU8_spec {rv : SymVal} {env : SymEnv} (h : isClosedNegU8 rv = true) : ∃ n, rv.eval env = u8Val n ∧ Spec.closedNegative (Int.ofNat n) := by
  let ⟨n,h1,h31,hv⟩ := isClosedNegU8_sound h env
  exact ⟨n,hv,closedNegative_of_range h1 h31⟩
theorem isLitU8_sound {rv : SymVal} {k : Nat} (h : isLitU8 rv k = true) (env : SymEnv) : rv.eval env = u8Val k := by
  match rv with
  | .scalar (.lit ⟨.i8, false, bits⟩) =>
    dsimp only [isLitU8] at h
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_left h)
    have hk : k < U8_MOD := of_decide_eq_true (Anneal.InitLemmas.bool_and_right h)
    have hb := bits_eq_ofNat_of_toNat hbk
    dsimp only [SymVal.eval, SymScalar.eval]
    rw [hb, truncateBitsComp_u8_of_lt k hk]
  | _ => simp [isLitU8] at h
theorem isVarU8_sound {rv : SymVal} {idx n : Nat} (h : isVarU8 rv idx = true) (env : SymEnv) (hEnv : env idx = u8Val n) (hn : n < U8_MOD) : rv.eval env = u8Val n := by
  match rv with
  | .scalar (.var i .i8 false) =>
    dsimp only [isVarU8] at h; have hi : i = idx := of_decide_eq_true h; subst hi
    dsimp only [SymVal.eval, SymScalar.eval]; rw [hEnv]; dsimp only [u8Val]; rw [truncateBitsComp_u8_of_lt n hn]
  | _ => simp [isVarU8] at h
theorem isLitBool_sound {rv : SymVal} {b : Bool} (h : isLitBool rv b = true) (env : SymEnv) : rv.eval env = Val.bool b := by
  match rv with
  | .bool (.lit x) =>
    dsimp only [isLitBool] at h; have hx : x = b := of_decide_eq_true h; subst hx; rfl
  | _ => simp [isLitBool] at h
end Helpers
end
