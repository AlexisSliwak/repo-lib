# Vault concurrency proof

The safety claim covers cooperating clients of **one physical vault**. Successful
library writes have the same effect as applying each reviewed change once, in
commit order. A review of an older snapshot cannot overwrite a newer one.
Membership is per path. Publishing a path never enrolls a peer.

## Reproduce the checks

From the repository root, run the full [explicit-state checker](vault-protocol.mjs)
offline with Node.js 22.13 or newer. It needs no installed packages.

```sh
node verification/vault-protocol.mjs
```

The checker visits 66,213 states and 267,664 transitions across five starting
snapshots. It reports a trace and exits unsuccessfully on a violation.
[The regular tests](../tests/vault-protocol.test.mjs) use smaller bounds and
exercise eight intentionally broken protocols. They also pass every shape of
three members' absent, private and linked slots through the production
[VaultTree](../src/core/vault-tree.ts) with in-memory chunks. The test checks
all three writers and six operations across 55 storage layouts, including
detached slots that still refer to the same immutable data. After a manifest
round trip, the visible bytes, membership and exact set of retained blobs
must match the model in all 990 cases, including rejected operations.

```sh
pnpm exec vitest run tests/vault-protocol.test.mjs
```

For the [inductive proof](vault.smt2), use a local Z3 executable. This proof
was checked with Z3 4.8.12. [The CI script](check.sh)
checks the full enumerator and the exact solver responses. Run
`bash verification/check.sh` from the repository root with both tools installed.

```sh
z3 verification/vault.smt2
```

The five results must be `unsat`, `unsat`, `sat`, `unsat`, `sat` in order.
Reject solver errors, missing results or `unknown`. The first two queries rule
out a bad initial state and a step that breaks the transaction invariant. The
fourth rules out a membership or visibility violation. The two satisfiable
queries check that the assumptions allow both an invalidated peer review and
cleanup of a file with a remaining peer.

## Mapping the model to the implementation

| Model step | Required implementation behavior |
| --- | --- |
| Read | Authenticate the vault ID and the complete snapshot. Bind the worktree, path, scope, action and expected sealed manifest to this review. |
| Approve | Finish user interaction outside the writer transaction. Only the reviewed selection is eligible. |
| Begin | Acquire SQLite's writer reservation with `BEGIN IMMEDIATE` on the same canonical database for all threads, processes and configuration paths. |
| Validate | While holding the reservation, compare the exact expected sealed manifest, including its revision, with the current one. Recheck the live workflow preconditions. On mismatch, discard the plan. |
| Stage | Keep encrypted data, membership changes and the new sealed manifest inside the transaction. Other readers can observe only committed snapshots. |
| Commit | Publish the whole library change and a fresh seal together. This is the library write's linearization point. |
| Abort | Roll back and discard approval on stale review, cancellation, failure or pre-commit crash. A fresh attempt requires a fresh snapshot. |

The model uses logical revision numbers to name unique seals in publication
order. The implementation only needs equality of authenticated snapshots and
freshness on every publication, including one that restores identical contents.
A read linearizes when it takes its consistent committed snapshot. A crash
after commit can lose the acknowledgement. Inspect the current state before a
new review because the old approval may already have taken effect.

## Induction

For every client, a writer reservation belongs to that client exactly in the
locked, checked and staged phases. At most one client owns it. Every non-idle
client has a snapshot no newer than the published one. Checked and staged
clients have the **current** snapshot. A review may become stale while waiting.

The SMT model starts with all clients idle. It chooses an arbitrary stepper
and observer, including the possibility that they are equal. The step can
change only the stepper's local phase and reviewed version, plus the common
owner and revision. Given the invariant for those two clients, the negation of
the observer's next invariant is unsatisfiable. Because the observer is
arbitrary, induction covers any number of clients and any finite execution.
The same query checks that only a current staged writer can publish, every
publication advances the revision, and abort or rejection clears the approval.
This establishes safety without assuming fair scheduling.

For one path, each binding stores an absent value, a private value, or a link
to the shared object. A shared object exists exactly when a link exists. The
second proof treats bytes as opaque values and observes an arbitrary peer.
`another` means that at least one other member links to the object. Checking
an arbitrary peer needs only the implication that a linked peer makes
`another` true.

- Writing creates or replaces a private value unless the writer is linked.
  Writing through a link updates the shared value for exactly the linked members.
- Publishing transfers a private value to a new object with a single member.
  Joining requires an absent slot and an existing object.
- Detaching preserves the member's visible bytes as an independent copy.
  Cleanup removes only that binding's slot. The last departing member releases
  the shared object.

These pointwise properties compose across independent paths when the approved
delta is staged and published atomically. Updates affect saved views only.
They never authorize a write to another member's checkout.

## Reads across commits

[The blob lifetime model](blob-lifetime.smt2) follows one immutable file
version from publication. Its slots may be private, linked or a mixture
after a detach. The state tracks the two slot counts separately from the
storage reference count. A shared overwrite drops every linked reference.
A private write drops just that slot's old reference. Detach and share
move a slot between groups without changing the reference count. The
model checks that retirement occurs only when the final reference goes
away and that retired bytes cannot become live again.

An arbitrary reader may pause between chunks. Its review keeps the original
revision. Under the assumptions of atomic publication, immutable authenticated
chunks and intact storage, a missing chunk implies that the review is stale.
The reader must still check the revision before accepting a complete result.
The proof does not establish the integrity of the cryptographic primitives,
SQLite or the disk.

The four results are `unsat`, `unsat`, `sat`, `sat`. The last two require
a mid-read commit with and without a remaining private copy. In both
cases the review becomes stale. The [workflow tests](../tests/vault-workflows.test.ts)
pause the production reader after one of three chunks and commit a peer's
overwrite. They check which original bytes remain readable, rejection of
the old review and the contents of a fresh restore.

## Profile activation

[The profile model](profile-activation.smt2) follows one new profile ID, its
conditional entry in the library and its registration in the configuration.
The configuration writer holds its lock across those two publications.
A peer can commit an unrelated change between them. The peer must preserve
the conditional entry, and a reviewer can see the old configuration with
the newer library. An abandoned lock may be cleared only once the owner has
stopped. Each member has one authoritative configuration.

If a reviewer sees the new entry before activation, the old view omits it.
That view may be published only while the sealed head still matches and the
configuration still has the original set of profile IDs and projects. The
ID check matters even with a perfect database lock. The configuration can
change without another SQLite write. Renaming, selecting or archiving an
existing profile leaves its registration intact. Ordinary approval checks
still compare the full relevant selection.

The additional solver results are `unsat`, `unsat`, `sat`, `sat`. The
first two rule out a bad starting state and a transition that leaves a
registered profile without its entry. The third gives a legal retry after
an interrupted registration. The fourth shows how checking only the sealed
head would allow an older view to discard a newly activated entry. Tests in
[the profile suite](../tests/vault-profiles.test.ts) pause a real writer
between the two publications and check both outcomes.

## Project archives and reconnection

Project archiving changes the workspace selection in configuration. The
member keeps its entries and links. Both active and archived registrations
participate in ownership checks. Publish any pending profile recovery under
the configuration lock before changing the workspace schema. Backups select
active projects and retain every profile of those projects. Read-only vault
verification still checks every saved entry of the member.

Reconnecting a moved checkout publishes a verified, independent copy before
saving the new registration. The original project stays registered until
the configuration save succeeds, then becomes archived. A failed save can
leave a complete copy outside the active registry. A fresh review can reuse
it only after checking the new checkout, old source and matching destination.
The original links stay with the old entry. These configuration and recovery
steps are exercised in [workflow tests](../tests/vault-workflows.test.ts)
and [project tests](../tests/project-management.test.ts). The solver model
covers vault publication, not the separate registration write.

## Linked file decisions

[The linked sync model](linked-sync.smt2) considers one member, an arbitrary
distinct peer and a single linked path. Positive integers represent content
identities. Zero means a missing checkout or no previous match. Equality
abstracts the comparison of SHA-256 digests of the entire byte streams. The
comparison assumes distinct content has a distinct identity. Digests stay
inside the encrypted member entry and the current operation. A peer
publication changes the saved version without advancing our last match.

The first three Z3 queries must return `unsat`. Project-wide sync cannot
replace a changed or unknown side. No stale, unapproved or ineligible step
can change either copy. A successful publication records a match only for
its own member and never removes a file. Five `sat` witnesses exercise
publication, restore, a native restore followed by database rollback, an
explicit conflict resolution and a metadata-only match.

[The production decision function](../src/core/linked-files.ts) is tested over
all 48 combinations of three content identities, an optional missing checkout
and an optional previous match. [The workflow tests](../tests/vault-workflows.test.ts)
exercise the actual Git checks, encrypted database, concurrent approvals,
unchecked rows and retry after a failed commit. [The desktop checks](../tests/desktop/workspaces.mjs)
exercise fresh review from a comparison and an edit during approval.

The model assumes the eligibility checks in `syncLinkedFiles` and
`copyPlannedFile` reflect the reviewed worktree and file, with a stable Git
index and path during publication. While one operation holds the configuration
lock, later files reuse its index read only if the `.git` entry, index and
configuration keep the same file identity, size and timestamps. Any difference
repeats the complete check. Paths are always inspected live. Uncommitted
encrypted library writes inside a single transaction may stage concurrently
while sharing only in-flight directory checks and rolling back atomically on
failure; native checkout replacements remain ordered per file. [Profile scope
tests](../tests/locked-profile-scope.test.ts) change each input between files. The SQLite writer orders cooperating
library clients. An editor or Git process can still change the filesystem
outside that protocol. Native replacements are atomic per file, with no
transaction spanning a checkout and SQLite. Staging the outgoing changes
first allows vault rollback. A later failure reports completed restores.
The same reporting rule applies to ordinary Restore if the transaction
recording a linked match fails after a checkout replacement. A fresh
review can record matching bytes without rewriting either file.

A missing linked checkout file uses [exclusive creation](../src/core/atomic-file.ts).
[Node's link operation](https://nodejs.org/docs/latest-v22.x/api/fs.html#fspromiseslinkexistingpath-newpath)
adds a second name for the complete staged sibling, then the staging name
is removed. [A competing creation](https://man7.org/linux/man-pages/man2/link.2.html)
makes publication fail. Unsupported hard links also stop the restore.
[The atomic file tests](../tests/atomic-file.test.ts) inject a competing
creation at publication time. Existing files use a checked rename. The
checks cannot exclude an external edit in the final interval before rename.

## Mapping to the application

[Workflow decisions](../src/core/workflows.ts) capture a worktree, member,
project, profile and reviewed files. A [session](../src/core/vault-session.ts)
holds one expected sealed manifest, a copy of the unlocked key and an
operation-local logical tree. An [async context](../src/core/vault-context.ts)
routes [logical file operations](../src/core/vault-io.ts) to that tree. Physical
checks still inspect the actual directories. A nested read-only inventory
checks the physical mount on entry and verifies the database location again
on exit. Only virtual children come from the session snapshot. The checkout
is checked at each descent. Native scans and writers keep their live path
checks. [Vault traversal tests](../tests/vault-concurrent-staging.test.ts)
exercise a new nested checkout and a changed physical root.

A comparison opened later must
match the original revision, selection and key generation. It cannot approve
a write. A revoked key can finish verification or rollback of an already
started, writer-owned profile switch only.

The [database](../src/core/vault-database.ts) uses one local SQLite file with
DELETE journaling and synchronous EXTRA. New files use 64 KiB pages. Existing
files keep their page size, which does not affect the transaction protocol. A configuration lock comes first,
then [BEGIN IMMEDIATE](https://www.sqlite.org/lang_transaction.html).
Independent configuration files still contend on the same SQLite writer.
A busy reservation can wait briefly with cancellation. The transaction
compares the sealed head after reservation and the UPDATE checks the same
bytes again. COMMIT publishes the new head and chunks together. If a reader
blocks COMMIT, [SQLite leaves the transaction active](https://www.sqlite.org/lang_transaction.html#implicit_versus_explicit_transactions).
Only a known SQLITE_BUSY result allows a bounded retry of that same COMMIT.
The writer stays staged while waiting. It rechecks the database location,
cancellation and approval on each retry. Staged operations never run twice.
On exhaustion the caller rolls back. An uncertain commit is never retried.
A new random revision and a freshly sealed envelope distinguish equal plaintexts.
Encrypted transfers yield between chunks to process cancellation and lock
events. Byte progress counts staged data. Only a successful commit publishes
the new manifest. Readers use an authenticated manifest and immutable chunk IDs. A writer
can retire a chunk while a reader is working. If a chunk is missing, the
reader rechecks the sealed head. A newer head invalidates the review. A
missing chunk under the same head fails authentication. Unauthenticated
chunks always fail the read, and the final snapshot check rejects stale results.
A permissible read does not pin a transaction during a user prompt.

**Verify saved files** uses the same read protocol. It authenticates each distinct
blob reachable from the active member, including archived profile files and
restore addresses. It checks the workspace selection again, then returns
through the session’s final freshness check before reporting totals.
Verification does not reserve a writer or publish a new revision. A later
publication can invalidate the result immediately. A successful check says
nothing about another member’s private files, unreferenced storage or the
checkout. The [workflow tests](../tests/vault-workflows.test.ts) cover
damaged data, cancellation and a concurrent commit during verification.

- A worktree joins a path only through an explicit membership change.
  A base update replaces exactly the references in that group. Other
  private entries and profile overrides remain independent. Immutable
  references let a detached copy keep its bytes. Retiring the final
  reference verifies the old payload and deletes its chunks in the transaction.
- Setup writes a sealed receipt for a new member. Publishing a configuration
  happens separately. If that save fails, another member's commit preserves
  the receipt. Retrying requires the same action, config path, workspace,
  worktree identity, target and any input snapshot. A fresh approval,
  source recheck and copy verification precede activation. Unfinished
  databases with no complete manifest are never treated as empty libraries.
- An encrypted profile duplicate starts as independent references to the
  same immutable blobs. The sealed manifest records the new ID and a digest
  of the prior config path, workspace binding and profile registrations.
  If the ID was never activated, the old view
  omits only those provisional references after verifying each payload is
  still preserved. A writer checks those registrations again under the
  configuration lock before publishing that view. A successful registration is recognized
  by ID. A profile reset uses a [savepoint](https://www.sqlite.org/lang_savepoint.html)
  to retain its previous encrypted source for worktree recovery.
- Cleanup of the SQLite journal belongs to SQLite. Never open and close a
  second raw file descriptor to a live database in the same process. See
  [SQLite locking caveats](https://www.sqlite.org/howtocorrupt.html) and
  [atomic commit assumptions](https://www.sqlite.org/atomiccommit.html).
  A busy, invalid or stale snapshot fails closed. On an uncertain commit
  the caller must inspect current state before a new review.

[Thread and process tests](../tests/vault-process.test.ts) exercise competing initializers,
readers blocking publication, cancellation, revoked approvals, lost
acknowledgements, crashes and stale reviews. [Workflow tests](../tests/vault-workflows.test.ts)
and [profile tests](../tests/vault-profiles.test.ts) cover overlapping operations,
other configurations, private backup recovery, key revocation and the
separate configuration activation boundary.

## Storage assumptions

[Key handling](../src/core/vault-keyring.ts) uses Node's cryptographic APIs.
Version 1 uses scrypt with N = 131072, r = 8, p = 1 and the 16-byte random
vault ID as salt. See [OWASP's scrypt parameters](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt).
Each envelope has a new 32-byte salt, 12-byte IV, 16-byte authentication
tag and ciphertext. HKDF-SHA-256 derives a separate key per envelope.
[AES-256-GCM](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html)
authenticates a context containing the vault ID and record kind. Chunk
contexts also include the random blob ID and part number. Empty files
have an authenticated part. The sealed manifest records sizes, part counts
and names. The current format bounds the sealed manifest to 128 MiB and
a plaintext chunk to 256 KiB.

Native file reviews compare the [device ID](https://nodejs.org/docs/latest-v22.x/api/fs.html#statsdev),
inode, mode, size and modification and change times. On Windows, a path
lookup can return zero for the device while an open handle reports the
volume ID. In that case [the native reader](../src/core/vault-io.ts) verifies
the parent directory before and after a fresh file lookup. It obtains the
volume ID from the open directory and still requires a full match with the
file handle. This avoids opening private files just to obtain metadata.
[The file tests](../tests/vault-io.test.ts) check both the real match and a
wrong volume. On Windows, [credential checks](../src/core/vault-credential.ts)
compare each registered root and its resolved location before opening the
file, before reading and after reading. This also covers a junction that
reports a different device ID from its target. Windows can encode the
built-in local Administrator as [`LA`](https://learn.microsoft.com/en-us/windows/win32/secauthz/sid-strings).
The reader accepts that spelling only for the current user with account
RID 500 and the [local account SID](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-dtyp/81d92bba-d22b-4a8c-908a-554ab29148ab)
in its access token. A domain administrator can also have RID 500.

The passphrase unlocks one entire library. Member boundaries govern sync
behavior. They do not isolate users who have the key. The separate config,
worktree, desktop previews, filenames chosen for outer folders, storage sizes
and timing are outside the encrypted payload. The optional credential file
contains the passphrase and must be kept separate. Buffers are cleared
where practical. JavaScript strings, process memory, swap and OS caches
have no secure-erasure guarantee. A complete rollback of an offline database
cannot be detected without independent trusted state.

## Bounded exploration and limits

The Node checker enumerates every enabled step for three clients targeting
bindings A, B and A, with a third binding C as a passive observer. Each client
can attempt one transaction. The initial views are empty, private, published
to A, linked to A and B, or linked to all three. A change on another path
advances the seal while leaving this path intact. Every unfinished client can
abort. Equal states include all local base and staged snapshots and are visited
once per starting view. The regular suite uses three clients for the A and B
linked case and two for other starting views and negative examples.

Negative tests require concrete witnesses for separate locks, skipped validation,
content-only comparison, automatic retry with an old approval, seal reuse,
deletion of a peer's shared value, automatic enrollment and exposure of staged data.

The proofs assume unique authenticated snapshots, correct SQLite isolation
and crash recovery on a supported local filesystem, a stable database identity,
and callers that preserve the reviewed selection and obey the table above.
They verify the protocol model. Actual SQL, encryption, key handling, path
validation and workflow integration require separate tests. External database
replacement or rollback, network filesystems, faulty storage, starvation and
arbitrary external edits are outside the model. Git updates, configuration
writes and checkout edits have separate recovery rules. A SQLite rollback
cannot undo those effects.
