; Observe one fresh profile ID and one client that may have prepared the
; old view while that profile was staged. All other work is interference.
; The config writer holds its lock from just before publishing the pending
; profile until activation or abandonment. The SQLite lock may be released
; in between. An abandoned lock is cleared only after the writer is gone.
(set-logic QF_LIA)
(define-fun safe ((stored Bool) (pending Bool) (registered Bool) (owner Bool)
                  (revision Int) (review Int)) Bool
  (and (>= revision 0) (>= review (- 1)) (<= review revision)
       (= stored (or pending registered))
       (=> owner (and pending (not registered)))
       (=> (= review revision) pending)))

; ID absent, no old-view review.
(push)
(assert (not (safe false false false false 0 (- 1))))
(check-sat)
(pop)

(declare-const stored Bool)
(declare-const pending Bool)
(declare-const registered Bool)
(declare-const owner Bool)
(declare-const revision Int)
(declare-const review Int)
(assert (safe stored pending registered owner revision review))

; A step is a linearized config change, a sealed commit, or a read.
(declare-const op Int)
(assert (and (>= op 0) (<= op 7)))
(define-fun stage () Bool (= op 0))
(define-fun activate () Bool (= op 1))
(define-fun abandon () Bool (= op 2))
(define-fun read-old () Bool (= op 3))
(define-fun attempt () Bool (= op 4))
(define-fun finish-new () Bool (= op 5))
(define-fun peer () Bool (= op 6))
; 7 represents a name, active profile or archive edit. It cannot change
; the set of profile IDs or their owning projects.
(assert (=> stage (not stored)))
(assert (=> (or activate abandon) owner))
(assert (=> read-old (and pending (not registered))))
(assert (=> finish-new (and registered pending)))
(assert (=> (= op 7) (not owner)))

; Only one client can update this member under the config lock. Even a
; matching sealed head must be rejected if the config now names the ID.
(define-fun eligible () Bool (and attempt (not owner) (= review revision)))
(define-fun discard () Bool (and eligible (not registered)))
(define-fun next-stored () Bool (ite discard false (or stored stage)))
(define-fun next-pending () Bool (and (not (or discard finish-new)) (or pending stage)))
(define-fun next-registered () Bool (or registered activate))
(define-fun next-owner () Bool (and (not (or activate abandon)) (or owner stage)))
(define-fun next-revision () Int
  (ite (or stage discard finish-new peer) (+ revision 1) revision))
(define-fun next-review () Int (ite read-old revision (ite attempt (- 1) review)))

(push)
(assert (not (and
  (safe next-stored next-pending next-registered next-owner next-revision next-review)
  (=> registered (and next-registered next-stored))
  (=> discard (and pending (not registered) (not owner)))
  (=> peer (and (= stored next-stored) (= pending next-pending))))))
(check-sat)
(pop)

; A legitimate retry can discard an abandoned conditional entry.
(push)
(assert discard)
(check-sat)
(pop)
; Counterexample to checking the sealed head alone. A staged entry is read
; before the owner installs its config pointer, with no intervening commit.
(push)
(assert (and eligible registered stored pending (not discard)))
(assert (not (safe false false next-registered false (+ revision 1) (- 1))))
(check-sat)
(pop)
