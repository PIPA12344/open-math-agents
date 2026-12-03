import OMAStatements.S_oeis_a385613
import Mathlib

/-!
For a prime above 3 the first three updates end at floor((p²-1)/9).
The two residues modulo 3 give explicit quadratic starting points for
the remaining search. It suffices to revisit a value at most p or enter
the recorded cycle. Its least period is certified below from the orbit
listed by Ya-Ping Lu in OEIS A385613.
-/

namespace OMA.R_oeis_a385613_R1

open OMA.S_oeis_a385613 Function

def H1 : Prop := ∀ u : ℕ, 0 < u → (3*u+1).Prime → 3*u+1 ≠ 122827 →
  ∃ k : ℕ, let y := f^[k] (u^2 + 2*u/3); y ≤ 3*u+1 ∨ y = 122827

def H2 : Prop := ∀ u : ℕ, 0 < u → (3*u+2).Prime →
  ∃ k : ℕ, let y := f^[k] (u^2 + u + (u+1)/3); y ≤ 3*u+2 ∨ y = 122827

lemma even_step (n : ℕ) (h : Even n) : f n = n / 3 := by
  simp [f, h, Nat.not_odd_iff_even.mpr h]

set_option maxRecDepth 12000 in
set_option maxHeartbeats 2000000 in
lemma cycle_length : minimalPeriod f 122827 = 33 := by
  let v : Fin 33 → ℕ := ![122827,15086471928,5028823976,1676274658,558758219,
    558758218,186252739,186252738,62084246,20694748,6898249,47585839266000,
    15861946422000,5287315474000,1762438491333,1762438491332,587479497110,
    195826499036,65275499678,21758499892,7252833297,7252833296,2417611098,
    805870366,268623455,268623454,89541151,89541150,29847050,9949016,
    3316338,1105446,368482]
  let jump (n : ℕ) := if n = 122827 ∨ n = 6898249 then n^2-1
    else if n % 2 = 0 then n/3 else n-1
  have table : ∀ i : Fin 33, jump (v i) = v (i+1) := by decide
  have factors : ∀ i : Fin 33, v i = 122827 ∨ v i = 6898249 ∨ v i % 2 = 0 ∨
      ∃ d ∈ ({3,5,7,113,127} : Finset ℕ), 1 < d ∧ d < v i ∧ v i % d = 0 := by decide
  have step (i : Fin 33) : f (v i) = v (i+1) := by
    rw [← table]
    by_cases primeCase : v i = 122827 ∨ v i = 6898249
    · rcases primeCase with e | e <;> rw [e] <;> norm_num [f, jump]
    · have hn : ¬ ((v i).Prime ∧ Odd (v i)) := by
        rintro ⟨hp, ho⟩
        rcases factors i with e | e | even | ⟨d, _, hd, lt, rem⟩
        · exact primeCase (Or.inl e)
        · exact primeCase (Or.inr e)
        · rw [Nat.odd_iff] at ho
          omega
        · rcases (Nat.dvd_prime hp).1 (Nat.dvd_of_mod_eq_zero rem) with h | h <;> omega
      simp [f, jump, hn, primeCase, Nat.even_iff]
  have track (n : ℕ) : f^[n] 122827 = v (Fin.ofNat 33 n) := by
    induction n with
    | zero => rfl
    | succ n ih =>
      have one : (1 : Fin 33).val = 1 := by decide
      simpa only [iterate_succ_apply', ih, Nat.succ_eq_add_one, Fin.ofNat_add, one] using
        step (Fin.ofNat 33 n)
  have period : IsPeriodicPt f 33 122827 := (track 33).trans (by rfl)
  have uniqueStart : ∀ i : Fin 33, v i = 122827 → i = 0 := by decide
  have h := uniqueStart _ ((track (minimalPeriod f 122827)).symm.trans (isPeriodicPt_minimalPeriod f 122827))
  have rem : minimalPeriod f 122827 % 33 = 0 := congrArg Fin.val h
  have pos := period.minimalPeriod_pos (by decide)
  have le := period.minimalPeriod_le (by decide)
  omega

lemma three_steps (p : ℕ) (hp : p.Prime) (h : 3 < p) : f^[3] p = (p^2-1)/9 := by
  have h2 : ¬ 2 ∣ p := by intro hd; rcases (Nat.dvd_prime hp).1 hd with t | t <;> omega
  have h3 : ¬ 3 ∣ p := by intro hd; rcases (Nat.dvd_prime hp).1 hd with t | t <;> omega
  have hr : p % 6 = 1 ∨ p % 6 = 5 := by omega
  have hs : p^2 % 6 = 1 := by
    rw [Nat.pow_mod]
    rcases hr with e | e <;> rw [e]
  have hodd := hp.odd_of_ne_two (by omega)
  have e1 : Even (p^2-1) := by rw [even_iff_two_dvd]; omega
  have e2 : Even ((p^2-1)/3) := by rw [even_iff_two_dvd]; omega
  change f (f (f p)) = _
  rw [show f p = p^2-1 by simp [f, hp, hodd], even_step _ e1, even_step _ e2,
    Nat.div_div_eq_div_mul]

lemma transfer (x i : ℕ) (h : ∃ k d : ℕ, 0 < d ∧ f^[k+d] (f^[i] x) = f^[k] (f^[i] x)) :
    ∃ k d : ℕ, 0 < d ∧ f^[k+d] x = f^[k] x := by
  obtain ⟨k,d,hd,he⟩ := h
  refine ⟨k+i,d,hd,?_⟩
  rw [show k+i+d = (k+d)+i by omega, iterate_add_apply f (k+d) i, iterate_add_apply f k i]
  exact he

lemma prime_return (h1 : H1) (h2 : H2) (p : ℕ) (hp : p.Prime) (h : 3 < p)
    (hne : p ≠ 122827) : ∃ j : ℕ, 0 < j ∧ (f^[j] p ≤ p ∨ f^[j] p = 122827) := by
  have h3 : ¬ 3 ∣ p := by intro hd; rcases (Nat.dvd_prime hp).1 hd with t | t <;> omega
  let u := p/3
  have hu : 0 < u := by dsimp [u]; omega
  have split : p = 3*u+1 ∨ p = 3*u+2 := by dsimp [u]; omega
  have ret : ∃ k : ℕ, f^[k] ((p^2-1)/9) ≤ p ∨ f^[k] ((p^2-1)/9) = 122827 := by
    rcases split with e | e
    · have poly : (3*u+1)^2 = 9*u^2 + 6*u + 1 := by ring
      rw [e, show ((3*u+1)^2-1)/9 = u^2 + 2*u/3 by omega]
      exact h1 u hu (e ▸ hp) (e ▸ hne)
    · have poly : (3*u+2)^2 = 9*u^2 + 12*u + 4 := by ring
      rw [e, show ((3*u+2)^2-1)/9 = u^2 + u + (u+1)/3 by omega]
      exact h2 u hu (e ▸ hp)
  obtain ⟨k,hk⟩ := ret
  refine ⟨k+3, by omega, ?_⟩
  rwa [iterate_add_apply, three_steps p hp h]

theorem main : H1 → H2 → type_of% @OMA.S_oeis_a385613.main := by
  intro h1 h2 n avoidsZero
  clear avoidsZero
  have loop : ∃ k d : ℕ, 0 < d ∧ f^[k+d] 122827 = f^[k] 122827 := by
    have he := isPeriodicPt_minimalPeriod f 122827
    rw [cycle_length] at he
    exact ⟨0,33,by decide,he⟩
  induction n using Nat.strong_induction_on with
  | h n ih =>
    by_cases small : n ≤ 3
    · interval_cases n <;> exact ⟨4,1,by decide,by decide⟩
    by_cases hit : n = 122827
    · exact hit ▸ loop
    by_cases prime : n.Prime ∧ Odd n
    · obtain ⟨j,hj,hy⟩ := prime_return h1 h2 n prime.1 (by omega) hit
      rcases hy with hle | he
      · rcases lt_or_eq_of_le hle with hlt | hfix
        · exact transfer n j (ih _ hlt)
        · exact ⟨0,j,hj,by simpa using hfix⟩
      · apply transfer n j
        rw [he]
        exact loop
    · have hlt : f n < n := by simp only [f, if_neg prime]; split <;> omega
      exact transfer n 1 (ih (f n) hlt)

end OMA.R_oeis_a385613_R1
