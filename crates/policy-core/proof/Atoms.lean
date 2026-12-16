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
public import Helpers
@[expose] public section
namespace Atoms
open Trusted.MirAst Trusted.MirSemantics Anneal.MirWp Anneal.MirTotal
open Anneal.MirSymExec Anneal.MirSymExecCall Anneal.MirSymExec.SymTree Anneal.PureLift.BvLin
open Helpers Anneal.InitLemmas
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
    cases ha : atom (.bin op l r) with
    | true => exact ⟨.bin op l r, ha, hev⟩
    | false =>
      cases op with
      | bitAnd =>
        dsimp only [SymBool.eval, evalBinOpComp] at hev
        have hl : l.eval env = true := Anneal.InitLemmas.bool_and_left hev
        have hr : r.eval env = true := Anneal.InitLemmas.bool_and_right hev
        have hh : hasAtom l atom || hasAtom r atom = true := by simpa [hasAtom, ha] using h
        cases hlft : hasAtom l atom with
        | true => exact ihl hlft hl
        | false => rw [hlft] at hh; exact ihr (by simpa using hh) hr
      | _ =>
        dsimp only [hasAtom] at h
        rw [ha] at h
        cases h
  | cmp op l r => exact ⟨.cmp op l r, by simpa [hasAtom] using h, hev⟩
def atomBool (idx : Nat) (val : Bool) : SymBool → Bool | .var i => val && decide (i = idx) | .not (.var i) => (!val) && decide (i = idx) | .not (.not (.var i)) => val && decide (i = idx) | _ => false
theorem atomBool_sound {sub : SymBool} {env : SymEnv} {idx : Nat} {val b : Bool} (ha : atomBool idx val sub = true) (he : sub.eval env = true) (hEnv : env idx = Val.bool b) : b = val := by
  unfold atomBool at ha; split at ha
  · rename_i i
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha); subst hi; dsimp only [SymBool.eval] at he; rw [hEnv] at he; cases b <;> cases val <;> simp at ha he ⊢
  · rename_i i
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha); subst hi; dsimp only [SymBool.eval] at he; rw [hEnv] at he; cases b <;> cases val <;> simp at ha he ⊢
  · rename_i i
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha); subst hi; dsimp only [SymBool.eval] at he; rw [hEnv] at he; cases b <;> cases val <;> simp at ha he ⊢
  · cases ha
def atomEqU8 (idx k : Nat) : SymBool → Bool | .cmp .eq (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) => decide (i = idx) && decide (bits.toNat = k) | .not (.cmp .ne (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) => decide (i = idx) && decide (bits.toNat = k) | _ => false
def atomNeU8 (idx k : Nat) : SymBool → Bool | .cmp .ne (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) => decide (i = idx) && decide (bits.toNat = k) | .not (.cmp .eq (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) => decide (i = idx) && decide (bits.toNat = k) | _ => false
def atomLeU8 (idx k : Nat) : SymBool → Bool | .cmp .le (.var i .i8 false) (.lit ⟨.i8, false, bits⟩) => decide (i = idx) && decide (bits.toNat = k) | .not (.cmp .gt (.var i .i8 false) (.lit ⟨.i8, false, bits⟩)) => decide (i = idx) && decide (bits.toNat = k) | _ => false
theorem bits_eq_ofNat_of_toNat {bits : BitVec 128} {k : Nat} (h : bits.toNat = k) : bits = BitVec.ofNat 128 k := by rw [← h, bv_ofNat_toNat bits]
theorem eval_cmp_eq_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .eq (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = (Int.ofNat n == Int.ofNat k) := by
  dsimp only [SymBool.eval, SymScalar.eval]
  rw [hEnv]
  dsimp only [Helpers.u8Val]
  rw [truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem eval_cmp_ne_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .ne (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = (Int.ofNat n != Int.ofNat k) := by
  dsimp only [SymBool.eval, SymScalar.eval]
  rw [hEnv]
  dsimp only [Helpers.u8Val]
  rw [truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).2.1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem eval_cmp_le_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .le (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = decide (Int.ofNat n ≤ Int.ofNat k) := by
  dsimp only [SymBool.eval, SymScalar.eval]
  rw [hEnv]
  dsimp only [Helpers.u8Val]
  rw [truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).2.2.2.1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem eval_cmp_gt_u8 {env : SymEnv} {idx n k : Nat} (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : (SymBool.cmp .gt (.var idx .i8 false) (.lit ⟨.i8, false, BitVec.ofNat 128 k⟩)).eval env = decide (Int.ofNat n > Int.ofNat k) := by
  dsimp only [SymBool.eval, SymScalar.eval]
  rw [hEnv]
  dsimp only [Helpers.u8Val]
  rw [truncateBitsComp_u8_of_lt n hn, truncateBitsComp_u8_of_lt k hk, evalBinOpComp_eq, (evalBinOp_cmp_eq .i8 false (BitVec.ofNat 128 n) (BitVec.ofNat 128 k)).2.2.2.2.1, decodeScalar_u8 n hn, decodeScalar_u8 k hk]
theorem eval_not_sym (env : SymEnv) (b : SymBool) : (SymBool.not b).eval env = !(b.eval env) := rfl
theorem atomEqU8_sound {sub : SymBool} {env : SymEnv} {idx k n : Nat} (ha : atomEqU8 idx k sub = true) (he : sub.eval env = true) (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n = k := by
  unfold atomEqU8 at ha; split at ha
  · rename_i i bits
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    rw [eval_cmp_eq_u8 hEnv hn hk] at he
    exact Int.ofNat.inj (Anneal.MirSymExec.int_beq_iff_eq.mp he)
  · rename_i i bits
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    rw [eval_not_sym] at he; rw [eval_cmp_ne_u8 hEnv hn hk] at he
    cases hq : (Int.ofNat n == Int.ofNat k) with
    | true => exact Int.ofNat.inj (Anneal.MirSymExec.int_beq_iff_eq.mp hq)
    | false => simp [bne] at he; exact Int.ofNat.inj he
  · cases ha
theorem atomNeU8_sound {sub : SymBool} {env : SymEnv} {idx k n : Nat} (ha : atomNeU8 idx k sub = true) (he : sub.eval env = true) (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n ≠ k := by
  unfold atomNeU8 at ha; split at ha
  · rename_i i bits
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    intro hnk; subst hnk; rw [eval_cmp_ne_u8 hEnv hn hk] at he
    simp at he
  · rename_i i bits
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    intro hnk; subst hnk; rw [eval_not_sym] at he; rw [eval_cmp_eq_u8 hEnv hn hn] at he; simp at he
  · cases ha
theorem atomLeU8_sound {sub : SymBool} {env : SymEnv} {idx k n : Nat} (ha : atomLeU8 idx k sub = true) (he : sub.eval env = true) (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) (hk : k < U8_MOD) : n ≤ k := by
  unfold atomLeU8 at ha; split at ha
  · rename_i i bits
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    rw [eval_cmp_le_u8 hEnv hn hk] at he
    exact (Anneal.InitLemmas.int_ofNat_le_iff n k).mp (of_decide_eq_true he)
  · rename_i i bits
    have hi : i = idx := of_decide_eq_true (Anneal.InitLemmas.bool_and_left ha)
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_right ha)
    subst hi; have hb := bits_eq_ofNat_of_toNat hbk; rw [hb] at he
    rw [eval_not_sym] at he; rw [eval_cmp_gt_u8 hEnv hn hk] at he
    cases hle : decide (n ≤ k) with
    | true => exact of_decide_eq_true hle
    | false =>
      have hlt : k < n := Nat.lt_of_not_ge (of_decide_eq_false hle)
      have hgt : Int.ofNat n > Int.ofNat k := (Anneal.InitLemmas.int_ofNat_lt_iff k n).mpr hlt
      simp at he; exact absurd hgt he
  · cases ha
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
theorem isClosedNegU8_sound {rv : SymVal} (h : isClosedNegU8 rv = true) (env : SymEnv) : ∃ n, 1 ≤ n ∧ n ≤ 31 ∧ rv.eval env = Helpers.u8Val n := by
  unfold isClosedNegU8 at h; split at h
  · rename_i bits
    have h1 : 1 ≤ bits.toNat := of_decide_eq_true (Anneal.InitLemmas.bool_and_left h)
    have h31 : bits.toNat ≤ 31 := of_decide_eq_true (Anneal.InitLemmas.bool_and_right h)
    refine ⟨bits.toNat, h1, h31, ?_⟩
    have hb : bits = BitVec.ofNat 128 bits.toNat := bits_eq_ofNat_of_toNat rfl
    dsimp only [SymVal.eval, SymScalar.eval]
    conv => lhs; rw [hb, truncateBitsComp_u8_of_lt bits.toNat (Nat.lt_of_le_of_lt h31 (by decide : 31 < U8_MOD))]
    rfl
  · cases h
theorem closedNegative_of_range {n : Nat} (h1 : 1 ≤ n) (h31 : n ≤ 31) : Spec.closedNegative (Int.ofNat n) := by
  refine ⟨?_, ?_, ?_⟩
  · intro h; have hn : n = 0 := Int.ofNat.inj h; subst hn; exact Nat.not_succ_le_zero 0 h1
  · intro h; have hn : n = 64 := Int.ofNat.inj h; subst hn
    exact (Nat.not_le_of_gt (by decide : 31 < 64)) h31
  · intro h; have hn : n = 65 := Int.ofNat.inj h; subst hn
    exact (Nat.not_le_of_gt (by decide : 31 < 65)) h31
theorem isClosedNegU8_spec {rv : SymVal} {env : SymEnv} (h : isClosedNegU8 rv = true) : ∃ n, rv.eval env = Helpers.u8Val n ∧ Spec.closedNegative (Int.ofNat n) := by
  let ⟨n,h1,h31,hv⟩ := isClosedNegU8_sound h env
  exact ⟨n,hv,closedNegative_of_range h1 h31⟩
theorem isLitU8_sound {rv : SymVal} {k : Nat} (h : isLitU8 rv k = true) (env : SymEnv) : rv.eval env = Helpers.u8Val k := by
  unfold isLitU8 at h; split at h
  · rename_i bits
    have hbk : bits.toNat = k := of_decide_eq_true (Anneal.InitLemmas.bool_and_left h)
    have hk : k < U8_MOD := of_decide_eq_true (Anneal.InitLemmas.bool_and_right h)
    have hb := bits_eq_ofNat_of_toNat hbk
    dsimp only [SymVal.eval, SymScalar.eval]
    rw [hb, truncateBitsComp_u8_of_lt k hk]; rfl
  · cases h
theorem isVarU8_sound {rv : SymVal} {idx n : Nat} (h : isVarU8 rv idx = true) (env : SymEnv) (hEnv : env idx = Helpers.u8Val n) (hn : n < U8_MOD) : rv.eval env = Helpers.u8Val n := by
  unfold isVarU8 at h; split at h
  · rename_i i
    have hi : i = idx := of_decide_eq_true h; subst hi
    dsimp only [SymVal.eval, SymScalar.eval]; rw [hEnv]; dsimp only [Helpers.u8Val]; rw [truncateBitsComp_u8_of_lt n hn]
  · cases h
theorem isLitBool_sound {rv : SymVal} {b : Bool} (h : isLitBool rv b = true) (env : SymEnv) : rv.eval env = Val.bool b := by
  unfold isLitBool at h; split at h
  · rename_i x
    have hx : x = b := of_decide_eq_true h; subst hx; rfl
  · cases h
def isBoolSym : SymVal → Bool | .bool _ => true | _ => false
theorem isBoolSym_sound {rv : SymVal} (h : isBoolSym rv = true) (env : SymEnv) : ∃ b, rv.eval env = Val.bool b := by
  unfold isBoolSym at h; split at h
  · exact ⟨_, rfl⟩
  · cases h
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
end Atoms
end
