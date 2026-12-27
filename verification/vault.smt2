; A step of one arbitrary client a, observed by arbitrary client b.
; Phases 0 idle, 1 reviewing, 2 approved, 3 locked, 4 checked, 5 staged.
; The logical revision numbers distinct seals in publication order.
(declare-const a Int)
(declare-const b Int)
(declare-const phase (Array Int Int))
(declare-const base (Array Int Int))
(declare-const writer Int)
(declare-const revision Int)
(declare-const abort Bool)
(define-fun none () Int (- 1))
(define-fun valid ((i Int) (p Int) (v Int) (w Int) (r Int)) Bool
  (and (<= 0 p) (<= p 5) (>= r 0) (>= w none)
       (= (>= p 3) (= i w))
       (ite (= p 0) (= v none) (and (>= v 0) (<= v r)))
       (=> (>= p 4) (= v r))))
(assert (and (>= a 0) (>= b 0)))

; Base case for any number of idle clients.
(push)
(assert (not (valid b 0 none none 0)))
(check-sat)
(pop)

; Inductive hypothesis instantiated at the stepper and the observer.
(define-fun p () Int (select phase a))
(define-fun reviewed () Int (select base a))
(assert (valid a p reviewed writer revision))
(assert (valid b (select phase b) (select base b) writer revision))
; A contending approved client waits or aborts. Waiting is a stutter.
(assert (=> (and (= p 2) (not abort)) (= writer none)))
(define-fun stale () Bool (and (= p 3) (not (= reviewed revision))))
(define-fun commit () Bool (and (= p 5) (not abort)))
(define-fun q () Int (ite (or stale abort commit) 0 (+ p 1)))
(define-fun next-phase () (Array Int Int) (store phase a q))
(define-fun next-base () (Array Int Int)
  (store base a (ite (= q 0) none (ite (= q 1) revision reviewed))))
(define-fun next-writer () Int
  (ite (>= q 3) a (ite (= writer a) none writer)))
(define-fun next-revision () Int (ite commit (+ revision 1) revision))

; Check preservation, no stale publication, and consumption of approvals.
(push)
(assert (not (and
  (valid b (select next-phase b) (select next-base b) next-writer next-revision)
  (=> commit (and (= writer a) (= reviewed revision) (> next-revision revision)))
  (=> (not commit) (= next-revision revision))
  (=> (or stale abort commit)
      (and (= q 0) (= (select next-base a) none) (not (= next-writer a))))
  (=> (>= q 2) (= (select next-base a) reviewed))
  (=> (= q 1) (= (select next-base a) revision)))))
(check-sat)
(pop)

; Non-vacuity. A commit can really invalidate a different approved client.
(push)
(assert (and commit (not (= a b)) (= (select phase b) 2) (= (select base b) revision)))
(check-sat)
(pop)

; One path at a successful publication, with arbitrary worktree membership.
; Nonnegative integers denote opaque bytes. -1 is absent and -2 a link.
(assert commit)
(declare-const member Int)
(declare-const peer Int)
(declare-const slots (Array Int Int))
(declare-const shared Int)
(declare-const fresh Int)
(declare-const another Bool)
(declare-const op Int)
(define-fun link () Int (- 2))
(define-fun old () Int (select slots member))
(define-fun linked () Bool (= old link))
(define-fun other () Int (select slots peer))
(define-fun visible ((x Int) (s Int)) Int (ite (= x link) s x))
; Another summarizes existence of a linked member other than the actor.
; The proof needs only its implication for the arbitrary observed peer.
(assert (and (>= old link) (>= other link) (>= shared none) (>= fresh 0)))
(assert (= (>= shared 0) (or linked another)))
(assert (=> (and (not (= member peer)) (= other link)) another))

(define-fun write () Bool (= op 0))
(define-fun publish () Bool (= op 1))
(define-fun join () Bool (= op 2))
(define-fun detach () Bool (= op 3))
(define-fun cleanup () Bool (= op 4))
(assert (or write (and publish (>= old 0) (= shared none))
                  (and join (= old none) (>= shared 0))
                  (and detach linked) (and cleanup (not (= old none)))))
(define-fun updated () Int
  (ite write (ite linked link fresh)
  (ite cleanup none (ite detach shared link))))
(define-fun next-slots () (Array Int Int) (store slots member updated))
(define-fun next-shared () Int
  (ite (or (= updated link) another)
       (ite publish old (ite (and write linked) fresh shared)) none))

; Representation, membership, local effect, and every peer's view.
(push)
(assert (not (and
  (>= updated link) (>= next-shared none)
  (= (>= next-shared 0) (or (= updated link) another))
  (= (= updated link) (or publish join (and write linked)))
  (= (visible (select next-slots member) next-shared)
     (ite cleanup none (ite write fresh (ite join shared (visible old shared)))))
  (=> (not (= peer member))
      (and (= (select next-slots peer) other)
           (= (visible (select next-slots peer) next-shared)
              (ite (and write linked (= other link)) fresh (visible other shared))))))))
(check-sat)
(pop)

; Non-vacuity. Cleanup can leave another link to a live object.
(push)
(assert (and cleanup linked (not (= member peer)) (= other link)))
(check-sat)
(pop)
