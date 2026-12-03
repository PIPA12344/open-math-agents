import OMAStatements.S_oeis_a212294
import Mathlib

/-!
The twin primes below 20 have sum 75. Their subset sums fill [10,65].
For a prefix of sum S, inserting a new prime p copies [10,S-10] to
[p+10,p+S-10]. The intervals join whenever p+19 ≤ S. This gives a
cumulative gap criterion for the conjecture in OEIS A212294.
-/

namespace OMA.R_oeis_a212294_R1

open OMA.S_oeis_a212294 Finset

def H1 : Prop := ∀ b : ℕ, ∃ p > b, isTwinPrime p

def H2 : Prop := ∀ p : ℕ, 20 ≤ p → isTwinPrime p →
  p + 19 ≤ ((range p).filter (fun q => q.Prime ∧ ((q+2).Prime ∨ (q-2).Prime))).sum id

lemma extend (s : Finset ℕ) (p : ℕ) (hp : p ∉ s) (gap : p + 19 ≤ s.sum id)
    (cover : ∀ m, 10 ≤ m → m + 10 ≤ s.sum id → ∃ u ⊆ s, u.sum id = m) :
    ∀ m, 10 ≤ m → m + 10 ≤ (insert p s).sum id → ∃ u ⊆ insert p s, u.sum id = m := by
  intro m hm upper
  rw [sum_insert hp] at upper
  change m + 10 ≤ p + s.sum id at upper
  by_cases within : m + 10 ≤ s.sum id
  · obtain ⟨u, hu, he⟩ := cover m hm within
    exact ⟨u, hu.trans (subset_insert _ _), he⟩
  · obtain ⟨u, hu, he⟩ := cover (m - p) (by omega) (by omega)
    refine ⟨insert p u, insert_subset_insert _ hu, ?_⟩
    rw [sum_insert (fun h => hp (hu h)), he]
    change p + (m - p) = m
    omega

lemma small (m : ℕ) (hm : m < 10) : isSum m ↔ m ∈ ({0,3,5,7,8} : Finset ℕ) := by
  let s : Finset ℕ := {3,5,7}
  have table : ∀ i : Fin 10, (∃ u ∈ s.powerset, u.sum id = i.val) ↔
      i.val ∈ ({0,3,5,7,8} : Finset ℕ) := by decide
  have allowed : ∀ i : Fin 10, isTwinPrime i.val ↔ i.val ∈ s := by
    unfold isTwinPrime
    decide
  constructor
  · rintro ⟨u, ht, he⟩
    apply (table ⟨m, hm⟩).1
    refine ⟨u, mem_powerset.mpr ?_, he⟩
    intro q hq
    have hle : q ≤ m := he ▸ single_le_sum (f := id) (fun i _ => Nat.zero_le i) hq
    exact (allowed ⟨q, by omega⟩).1 (ht q hq)
  · intro h
    obtain ⟨u, hu, he⟩ := (table ⟨m,hm⟩).2 h
    refine ⟨u, ?_, he⟩
    intro q hq
    have hmem := mem_powerset.mp hu hq
    have hlt : q < 10 := by simp [s] at hmem; omega
    exact (allowed ⟨q,hlt⟩).2 hmem

set_option maxRecDepth 16000 in
set_option maxHeartbeats 2000000 in
lemma coverage (unbounded : H1) (gap : H2) (m : ℕ) (hm : 10 ≤ m) : isSum m := by
  let T (n : ℕ) := (range n).filter (fun q => q.Prime ∧ ((q+2).Prime ∨ (q-2).Prime))
  have cover (n : ℕ) (hn : 20 ≤ n) :
      ∀ v, 10 ≤ v → v + 10 ≤ (T n).sum id → ∃ u ⊆ T n, u.sum id = v := by
    induction n, hn using Nat.le_induction with
    | base =>
      let seed : Finset ℕ := {3,5,7,11,13,17,19}
      have eqSeed : T 20 = seed := by decide
      have total : seed.sum id = 75 := by decide
      have cert : ∀ j : Fin 66, 10 ≤ j.val → ∃ u ∈ seed.powerset, u.sum id = j.val := by decide +kernel
      rw [eqSeed, total]
      intro v hv htop
      obtain ⟨u, hu, he⟩ := cert ⟨v, by omega⟩ hv
      exact ⟨u, mem_powerset.mp hu, he⟩
    | succ n hn ih =>
      by_cases ht : n.Prime ∧ ((n+2).Prime ∨ (n-2).Prime)
      · have he : T (n+1) = insert n (T n) := by simp [T, range_add_one, filter_insert, ht]
        rw [he]
        exact extend _ _ (by simp [T]) (gap n hn ht) ih
      · simpa [T, range_add_one, filter_insert, ht] using ih
  obtain ⟨p, hp, ht⟩ := unbounded (m+20)
  have hmem : p ∈ T (p+1) := mem_filter.mpr ⟨mem_range.mpr (by omega), ht⟩
  have hle : p ≤ (T (p+1)).sum id := single_le_sum (f := id) (fun i _ => Nat.zero_le i) hmem
  obtain ⟨u, hu, he⟩ := cover (p+1) (by omega) m hm (by omega)
  exact ⟨u, fun q hq => (mem_filter.mp (hu hq)).2, he⟩

theorem main : H1 → H2 → type_of% @OMA.S_oeis_a212294.main := by
  classical
  intro unbounded gap n hn
  have allLarge := coverage unbounded gap
  have base : Nat.count isSum 10 = 5 := by
    rw [Nat.count_eq_card_filter_range]
    have eqs : (range 10).filter isSum = {0,3,5,7,8} := by
      ext m
      simp only [mem_filter, mem_range]
      constructor
      · rintro ⟨hm, h⟩
        exact (small m hm).1 h
      · intro h
        have hm : m < 10 := by simp at h; omega
        exact ⟨hm, (small m hm).2 h⟩
    rw [eqs]
    decide
  have counts (k : ℕ) : Nat.count isSum (10+k) = 5+k := by
    induction k with
    | zero => exact base
    | succ k ih => rw [Nat.add_succ, Nat.count_succ, if_pos (allLarge _ (by omega)), ih]; omega
  have hc := counts (n-6)
  rw [show 10 + (n-6) = n+4 by omega] at hc
  change Nat.nth isSum (n-1) = n+4
  rw [show n-1 = Nat.count isSum (n+4) by omega]
  exact Nat.nth_count (allLarge _ (by omega))

end OMA.R_oeis_a212294_R1
