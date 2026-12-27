; Follow one immutable blob from first publication. All chunks share its
; lifetime because SQLite publishes the chunk set and manifest together.
; A reader can span commits. Its reviewed seal never changes in place.
(set-logic QF_LIA)
(declare-const parts Int)
(assert (> parts 0))
(define-fun safe ((p Int) (g Int) (refs Int) (live Bool)
                  (head Int) (review Int) (cursor Int)) Bool
  (and (>= p 0) (>= g 0) (= refs (+ p g)) (= live (> refs 0))
       (>= head 0) (<= (- 1) review head) (<= 0 cursor parts)
       (=> (= review (- 1)) (= cursor 0))
       (=> (= review head) live)))

; Fresh bytes are initially referenced by one private slot or an entire
; linked group. An arbitrary number of initial references also suffices.
(declare-const private Int)
(declare-const links Int)
(push)
(assert (and (>= private 0) (>= links 0) (> (+ private links) 0)))
(assert (not (safe private links (+ private links) true 0 (- 1) 0)))
(check-sat)
(pop)

(declare-const refs Int)
(declare-const live Bool)
(declare-const head Int)
(declare-const review Int)
(declare-const cursor Int)
(assert (safe private links refs live head review cursor))
(declare-const op Int)
(assert (<= 0 op 11))
(define-fun share () Bool (= op 0))
(define-fun join () Bool (= op 1))
(define-fun detach () Bool (= op 2))
(define-fun unlink () Bool (= op 3))
(define-fun remove-private () Bool (= op 4))
(define-fun replace-group () Bool (= op 5))
(define-fun duplicate () Bool (= op 6))
; 7 is a commit elsewhere. 11 is an abort before publication.
(define-fun open () Bool (= op 8))
(define-fun read-part () Bool (= op 9))
(define-fun finish () Bool (= op 10))
(assert (=> (or share remove-private duplicate) (> private 0)))
(assert (=> share (= links 0)))
(assert (=> (or join detach unlink replace-group) (> links 0)))
(assert (=> open (and (= review (- 1)) (> refs 0))))
(assert (=> read-part (and (>= review 0) (< cursor parts))))
(assert (=> finish (and (>= review 0) (= cursor parts))))

; Compare slot changes with the separate reference counter. A linked
; overwrite drops one old reference per joined member, including the writer.
(define-fun next-private () Int
  (+ private (ite (or detach duplicate) 1 (ite (or share remove-private) (- 1) 0))))
(define-fun next-links () Int
  (ite replace-group 0 (+ links (ite (or share join) 1 (ite (or detach unlink) (- 1) 0)))))
(define-fun drops () Int (ite replace-group links (ite (or unlink remove-private) 1 0)))
(define-fun next-refs () Int (+ (- refs drops) (ite (or join duplicate) 1 0)))
(define-fun retire () Bool (and (> drops 0) (= drops refs)))
(define-fun next-live () Bool (and live (not retire)))
(define-fun next-head () Int (ite (<= op 7) (+ head 1) head))
(define-fun missing () Bool (and read-part (not live)))
(define-fun close () Bool (or missing finish))
(define-fun next-review () Int (ite open head (ite close (- 1) review)))
(define-fun next-cursor () Int (ite close 0 (ite read-part (+ cursor 1) cursor)))

(push)
(assert (not (and
  (safe next-private next-links next-refs next-live next-head next-review next-cursor)
  (=> missing (< review head))
  (=> (and replace-group (> private 0)) next-live)
  (=> retire (and (= next-private 0) (= next-links 0)))
  (=> (and (>= review 0) (not close)) (= next-review review))
  (=> (and finish (= review head)) (and live (= cursor parts))))))
(check-sat)
(pop)

; A real mid-stream overwrite may retire the final reference. Keeping
; a detached copy preserves those chunks but still invalidates the review.
(assert (and replace-group (= review head) (< 0 cursor parts)))
(push)
(assert (and (= private 0) retire (< next-review next-head)))
(check-sat)
(pop)
(push)
(assert (and (> private 0) next-live (< next-review next-head)))
(check-sat)
(pop)
