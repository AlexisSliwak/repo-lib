# repo-lib audit map

All source paths below are relative to the repository root (four levels above this reference directory). Refresh symbols, tests, scripts, and applicable instructions before use. These are investigation routes, not pre-established findings. README.md and AGENTS.md own product constraints; tests provide evidence of specific behavior, not blanket proof of safety.

## Encrypted libraries

Start with the workspace selection and `vaultWorkflow` in `src/core/workflows.ts`.
Follow `setupVault` and `changeVaultLink` from `src/cli.tsx` and
`desktop/renderer.ts` through prompt ownership in `desktop/operations.ts`.
Use `tests/vault-workflows.test.ts` and `tests/desktop/workspaces.mjs`.
Create two isolated configurations, two checkouts with the same relative
project name and a single library. Hold a review in one client and commit
a change in the other. Does the stale approval fail without changing
either checkout? Check rejection even if the bytes change back.

- Follow `src/core/vault-keyring.ts`, `src/core/vault-credential.ts`,
  `src/core/vault-context.ts` and `src/core/vault-session.ts` through
  unlock, lock, cancellation, switches and late preview reads. Use
  `tests/vault-keyring.test.ts`, `tests/vault-credential.test.ts` and
  `tests/vault-cli-streams.test.ts`. Use synthetic credentials only. Clear
  inherited `REPO_LIB_KEY_FILE` and set a disposable `REPO_LIB_CONFIG`.
  Verify rejected permissions, stdout on locked JSON requests, and that
  diagnostics, drafts, child Git environments and settings omit secrets.
  On Windows, exercise both numeric and local Administrator (`LA`) ACL
  entries. Verify that another local user and a domain administrator with
  the same account RID cannot claim the local Administrator entry.
- Trace each logical read and write through `src/core/vault-io.ts` and
  `src/core/vault-tree.ts`. Use `tests/vault-io.test.ts`,
  `tests/vault-tree.test.ts` and `tests/vault-profiles.test.ts`. Compare
  private views before sharing, after one explicit join, after an update
  and after detach or cleanup. Check project boundaries, independent profile
  overrides and restore addresses. No join replaces a private slot. Check
  grouped offers for exact projects and conflicts with existing slots. During
  nested vault scans, change the physical mount or add a nested checkout as
  in `tests/vault-concurrent-staging.test.ts`.
- Run `vault verify` with a damaged or missing encrypted chunk, cancellation
  and a competing publication. Check that only the active member’s files,
  profiles and addresses contribute to totals. Assert no changes to the
  checkout, Git index or saved revision. Follow `vault join --pick` through
  the terminal and desktop. Filter out a choice, then cancel or select
  another file. With a new checkout, check empty offers, redirected input and
  cancellation before registration. Verify unchanged settings and revision.
  Review registration and its restore address before the separate file link.
  Approval must name the exact path and leave the checkout alone.
- Check `src/core/linked-files.ts` against the [linked sync model](../../../../verification/linked-sync.smt2).
  Exercise `vault sync` from independent configurations. Compare missing,
  matching, diverged and unknown files, active overrides and unchecked
  selections. Never copy a peer's last match or write into its checkout.
  In `tests/desktop/workspaces.mjs`, check both preview directions,
  stale edits and fresh approvals. Fail a commit after a native restore
  and verify the warning, encrypted rollback and retry for both linked sync
  and ordinary Restore. Make an unrelated private override unsafe during
  linked sync review and check both output streams for excluded paths.
- Compare lock order, snapshot validation, revision freshness and publication
  in `src/core/vault-database.ts` with [the protocol](../../../../verification/vault-protocol.md).
  Use `tests/vault-process.test.ts` for independent writers, crash recovery
  and cancellation. Check the model against membership and blob retention in
  `tests/vault-protocol.test.mjs`. Use `tests/vault-workflows.test.ts` to check
  a peer committing between chunks with and without a detached copy.
  Run `bash verification/check.sh` with
  Node and Z3. Report the model bounds and assumptions separately from
  integration evidence. Keep unrelated descriptors off live SQLite files.
- Verify backup and recovery with matching Git indexes, changed sources,
  archived overrides and a failed config save. Preserve the original,
  exclude other members, restore privately and require new approval on retry.
  Trace the configuration lock, enrollment receipt and profile activation
  separately from SQLite rollback. Observe the saved bytes and actual
  checkout after failure. Do not infer that Git or native writes rolled back.

## Flows and ownership

Compare `restoreWorkflow` with `pullWorkflow` using `tests/private-files.test.ts`.
Start dirty, detached and offline. Verify creations require review, tracked
copies stay saved and the index, refs and remotes stay unchanged. For
`removeWorkflow`, change the profile, fallback, index, local or saved copy
during confirmation. Check the remaining checkout, overrides and linked
peer independently. For `diffWorkflow`, exercise redirected streams,
stale approvals and binary, large and control-bearing text. Use
`tests/cli-status.test.ts` and `tests/payload-planning.test.ts` to compare
buffered all-project output with incremental desktop checks. Change the
registry during a scan and require the unpublished results to be discarded.

Trace `projectWorkflow` through registry validation, nested boundaries,
`snapshot` and vault ownership. Archive a missing nested checkout with an
active profile, back up its parent, then unarchive. Check preserved files,
scopes, links and the resulting schema. Re-clone only into a missing path.
Reconnect a moved checkout with an unexpected destination and a failing
configuration save. Verify complete retries against the new Git index and
every source and destination layer. Use `tests/project-management.test.ts`,
`tests/vault-workflows.test.ts` and `tests/desktop/projects.mjs`. Check that
encryption preserves the original archived associations with the plaintext
library and leaves them out of the encrypted copy.

In Electron, suspend during a secret prompt, file preview and review. Try
resume alone and a late reply after lock. Check that project focus refresh
preserves open controls and never fetches. Verify native menus reject stale
paths and that only verified desktop backups update the workspace date.

For the desktop entry point, trace `desktop/renderer.ts` through the named
preload methods, validated main-frame handlers and native selectors in
`desktop/main.ts` to the shared workflows. Check that selected checkout and
workspace roots still match before registration, pruning or copying. Check
prompt IDs, stale replies, single-operation ownership, window-close cancellation
and cleanup through `desktop/operations.ts`. Verify the desktop reviews creations,
replacements and tracked library removals together, rechecks the approved files,
and obtains separate approval for a remote Git update. Exercise
`tests/desktop-sync-review.test.ts`, `tests/desktop-operations.test.ts` and `pnpm desktop:test` with a graphical
session. The latter creates a synthetic config, Git project and app profile.
Trace per-file previews through the pending prompt and its captured file states.
Exercise partial approval across creations, replacements and removals, including
hidden selections across filtering and pagination. Verify that only checked
paths are revalidated for a partial apply and published or pruned.
Check stale prompt IDs, ownership and index changes, directional text diffs,
binary/oversize summaries and the absence of file contents in activity history.
Use `tests/desktop/review.mjs` to check whole groups, deselection outside a
filter, and hunk and text search across layouts. With **Limit to matches**,
change a scope, action or link before review. Verify only still-matching
checked copies apply and no tracked copies are pruned. Check `desktop/activity.ts` with
`tests/desktop/activity.mjs`. Search one result path at a time, clear hidden
results and verify reopening a project reads fresh data without replaying work.
For nested projects, follow the incoming Git tree changes before merge as well
as the private-file overlay. Exercise bare directories on either side,
ordinary and linked child checkouts, a missing child marker, and child
registration during approval with `tests/nested-sync-edges.test.ts`.
Trace `desktop/catalog.ts` and `desktop/switcher.ts` through the inspection
commands to `inspectProjectWorkflow` and `checkProjectsWorkflow`. Check
`tests/payload-planning.test.ts` for overlapping metadata reads, fresh
boundaries on retry, cancellation and workspace changes mid-scan. Verify
the final response contains all completed results even when progress events
arrive late. Check `tests/desktop-search.test.mjs` for Unicode and multi-term
matches across filename blocks. Change the query without changing the visible
projects. Check the filename, destination and search focus, then switch
workspaces and confirm the old results disappear. With `tests/project-inspection.test.ts`,
`tests/comparison-resources.test.ts` and `tests/desktop/browsing.mjs`, check
the automatic byte limit, missing and unsafe files, staged additions, nested
checkouts, profile overrides, cancellation and unavailable checkouts. Verify
that a bulk check returns only a summary, never a preview reader. Try an old
comparison after navigating, changing scope or editing the file. A review
started from a comparison must replan and respect selection preferences,
including on retry. Change a creation to an overwrite and remove an override.
Neither change should start checked. Check the smallest supported window,
keyboard navigation, pin scope, theme persistence and shortcuts on upgrade.

Trace desktop clone and repository settings through `cloneRepositoryWorkflow` and
`configureRemoteWorkflow`. Verify the intended origin, checkout/mirror ownership,
explicit fetch URL, branch configuration and separate confirmations using
`tests/desktop-remotes.test.ts`. Exercise a stale association, multiple fetch URLs,
and saved file selection defaults in the Electron smoke test.
Compare the desktop staging allowlist in `scripts/stage-desktop.mjs` with the
packaged resources using `scripts/verify-desktop.mjs` and
`tests/desktop-package.test.mjs`. Check changed bytes, unexpected files, links,
and the packaged manifest. Run `pnpm run desktop:package` and
`pnpm run desktop:test:packaged` on the host target with a display. The latter
loads the packaged app code in the Electron test harness. Check that the
Ubuntu CI AppArmor profile is scoped to the exact test executable and that
neither the packaged app nor the smoke test disables Chromium sandboxing.
The npm CLI has its own package allowlist.

Trace `desktop/settings.ts` through `desktop/services.ts` and `desktop/state.ts`.
Use `tests/desktop-state.test.ts` and `tests/desktop/controls.mjs` to check
legacy settings, project-specific review defaults, rebinding, corrupt preferences,
reset and a fresh process on a changed display. Check that reordering projects
preserves their existing preference keys. Reload and switch to another workspace
with matching project names and verify that overrides stay with the original roots.
Verify that visiting activity
or restarting from Updates preserves the last library or project position.
Disabling resume must clear it. Re-enable it and revisit the same project to
check that its location can be recorded again. Can reopening a session expose
previews, replay an approval or select a project from another workspace? Check
offline Git failures, credential redaction and a fresh preflight on retry.
Exercise `tests/desktop/catalog.mjs` and `tests/desktop/settings.mjs`. Verify
Back and Forward restore page and search only within this window. Replace a
profile and check both file and repository searches. Verify settings search
does not read other tabs and per-project reset preserves other settings.
Use `tests/desktop-remotes.test.ts` to replace the selected fetch row before
and during approval. Confirm that the original marker and HEAD survive.

Trace a text prompt through `desktop/drafts.ts` and `desktop/main.ts`. Use
**Edit entries** before approval. Change the profile before opening the form,
then during the form. Only the latter should block editing. Try a secret
prompt and consecutive approvals. Neither should offer inline edits. Use
`tests/desktop-drafts.test.ts` and `tests/desktop/recovery.mjs` to check invalid
input, renderer interruption, a locked keyring, stale encryption results and a
changed workspace or active profile. Replace a named profile with a new ID
and check both the active profile and form target before recovery. Test a
failed disk cleanup and retry. Verify that no plaintext, approvals,
selections or pending mutations return after reopening. Check layout across
restarts. In a disposable profile, test default retention and explicit deletion
in Help & logs and the uninstall review. Replace the state file during approval
and check that neither removal nor shutdown writes touch the replacement.

Follow a channel change through `desktop/updater.ts`, `desktop/releases.ts`
and `desktop/installer.ts` into `desktop/replacement.ts`,
`desktop/update-handoff.ts` and `desktop/update-worker.ts`. Check both launch
consent answers across restarts,
manual checks, independent notices and automatic download opt-in. Complete a
check and download while typing. Verify withdrawal, cancellation, stale
responses and focus in `tests/desktop/updates.mjs`. Compare running and offered
release notes with `repo-lib whats-new` and the release bodies. Check metadata,
redirects, checksums, cached bytes and archive paths. Test Stable → Nightly →
Stable with an existing shortcut. Manual and automatic offers must update the
running copy without opening a browser, asking for a folder or switching to a
second installation. Verify package ownership, unrelated files, explicit quit,
interrupted preparation, rollback on startup failure and postponed restart.
Try incompatible profiles, legacy desktop writers that drop drafts or consent,
and changed files before relaunch. Use `tests/desktop-updates.test.ts`,
`tests/desktop-replacement.test.ts` and the offline update in
`scripts/verify-update.mjs`. Keep all test installs isolated.
Compare the `repo-lib-workspaces-1`, `repo-lib-vaults-1` and `repo-lib-projects-3` markers in `scripts/release-assets.mjs`
with the staged manifest, download and installation receipt. Convert a
workspace while an offer is visible. The previous offer must be rechecked
before download, installation or relaunch.

Trace `transferWorkflow` into `src/core/backups.ts` using `tests/backups.test.ts`.
Can a manifest redirect the library, a nested checkout cross ownership, or a
changed index admit tracked bytes? Compare shared, private and archived data,
empty projects, binary files and restore sources through a round trip. Change
a source after approval and cancel during copying. Verify the old configuration
and library survive, no checkout is written, and any partial private folder is
reported even when cancellation owns the exit code.

| Area | Source and contract | Investigation and evidence |
| --- | --- | --- |
| Initialization and registration | `src/core/workflows.ts`: `initWorkflow`, `activeProject`; `src/core/markers.ts`; `src/core/git.ts`: `discoverGitRepositories` | Follow the setup and import lock, plaintext warning, empty destination validation, discovery, remote selection/local-only choice, existing-directory publication or new-directory staging rename, config save, and cleanup on failure. Does cancellation or save failure preserve pre-existing state? No payload should be imported. Compare lazy registration in add/push/pull's `activeProject` with strict resolution in list and README's registration claims. Use `tests/workflows.test.ts` initialization/registration cases and `tests/markers.test.ts`. |
| Root and project identity | `src/core/path-policy.ts`: containment; `src/core/config.ts`: `canonicalizePath`, `createConfig`, `validateConfig`, `loadConfig`; `src/core/projects.ts`: `projectPaths`, `resolveCurrentProject`, `resolvePathInProject`, `getProjectBoundaries` | Follow actual callers of lexical and canonical checks; an unused safety helper does not protect a flow. Check missing ancestors, overlap, root project `.`, Windows case/separators, directory aliases, malformed projects, and changed roots. Does the same project map to both spaces without escaping? Use `tests/config-projects.test.ts`, then exercise consequential workflow consumers. |
| Traversal, replacement, pruning | `src/core/filesystem.ts`: `assertSafePath`, `walkRegularFiles`, `collectSelectedFiles`, `copyFileAtomic`, `removeTrackedLibraryPaths`, `crossesNestedGitWorktree` | Check source and destination ancestors from the root before inspecting descendants. A linked worktree ancestor must also block pruning. Check leaf types, configured and unregistered nested repositories, `.git` files/submodules/worktrees, reserved marker segments, links/junctions, and missing paths. Follow mutations outside the shared helper too (config, marker, init cleanup). Does a conflicting library directory produce a preserving error, and can replacement failure lose the old destination? Trace shared `src/core/atomic-file.ts` replacement failure and temporary-file cleanup and bounded temporary names for long valid payload names; distinguish per-file replacement from whole-command atomicity. Start with `tests/filesystem.test.ts` and workflow integration cases; use outside sentinel files in fixtures. |
| Add and push eligibility | `src/core/workflows.ts`: `addWorkflow`, `pushWorkflow`; `src/core/git.ts`: `getTrackedFiles`, `getGitlinkPaths`, `getUntrackedNonIgnoredFiles` | Verify index entries include staged-new and missing-on-disk files. Explicit add accepts ignored regular files; add and push validate their full destination set and confirm differing library overwrites before copying; default push refreshes known payload and retains library-only files; `--all` discovers non-ignored additions and confirms before copying. Check that pruning waits for explicit approval and trace the side effects of `activeProject` before cancellation. Recheck nested boundaries in both worktree and library for known payload as well as discovered additions; the shared copy helper must reject nested Git destinations. Use `tests/git.test.ts` index cases and `tests/workflows.test.ts` add/push/cancel cases. |
| Pull state sequence | `src/core/workflows.ts`: `pullWorkflow`; `src/core/git.ts`: `inspectPullPreflight`, `pullFastForward`; filesystem cleanup/overlay | Check clean tracked state (including dirty submodules despite ignore configuration, while ignoring untracked submodule payload), attached branch, upstream identity, concrete matching fetch URL, and fast-forward failure before payload overlay. Follow the fresh index read after Git, complete removal and overwrite preview, confirmation, revalidation, pruning, copy loop and terminal result. Does a newly tracked payload stay out of the overlay? Can a type conflict in an ancestor or a later copy failure leave earlier copies behind? Record partial state accurately rather than promising rollback. Use the detailed route below. |
| CLI and observation | `src/cli.tsx`, `src/core/cli-args.ts`, `src/core/errors.ts`, `src/ui/workflow-app.tsx`: `WorkflowApp`; `listWorkflow` | Compare parsed commands/help with README, and exits 0/1/2/3/130 with actual process completion. Git subprocess statuses must map to public operational failure 1 through `exitCodeForError`; check `tests/errors.test.ts` and `tests/workflow-exit.test.tsx`. Follow prompt resolution/rejection, default cancel, non-TTY behavior, Ctrl-C during prompts versus busy operations, and final-frame/exit timing. Check stable list ordering, hidden metadata/nested projects, and whether returned skipped summaries reach users. Use `tests/cli-args.test.ts`, `tests/workflow-app.test.tsx`, workflow list tests, and package smoke checks. |
| Distribution and resource use | `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*.json`, `scripts/clean.mjs`, `scripts/verify-pack.mjs`, `.github/workflows/ci.yml`, `vitest.config.ts` | Verify compiled executable/metadata resolution and package allowlist exclude private data, audit output, and source-only skills. Check build cleanup boundaries and installed CLI smoke behavior. Measure only demonstrated concerns: bounded comparisons in `filesEqual`, bounded remote-discovery scheduling and subprocess closure, retained UI messages, Git output buffering and repository-identity freshness. Use synthetic sizes and repositories; do not infer a performance defect from code shape alone. |

Each row can be investigated separately, but root safety and filesystem conclusions must be reconciled across all mutating workflows. Keep Git preflight, post-pull index refresh, cleanup, and overlay under one owner. A narrow UI audit still follows cancellation to the active workflow; a narrow filesystem audit follows callers' root assumptions.

`src/core/path-policy.ts` owns pure containment, portable path conversion, Windows stream detection, and reserved metadata segments, shared by configuration, Git discovery and payload consumers. Filesystem safety must not import configuration loading or project/Git discovery. Check Windows alternate data streams are rejected before copying any selected files; test uppercase `.GIT` discovery and exclusion of Git administrative directories. Initialization must still reject discovered reserved project identities. Verify project identities reject reserved segments before registration or staging; `relativeProjectPath` must not let project-level mapping bypass payload policy. Check `assertLibraryProjectPath` in workflows before marker/config mutation and list traversal: a mapped project at or below a nested Git root in the library is protected even when the boundary lies above the mapped project.

Atomic staging cleanup failures must retain the primary cause/status and report
the temporary path without reading its contents. A successful rename consumes
staging and needs no additional removal. `tests/atomic-cleanup.test.ts` covers
stage/rename/cancellation failures; the config wrapper and terminal cancellation
must preserve the diagnostic, including wrapped causes. Keep the corresponding
config cleanup regression and `tests/workflow-exit.test.tsx` cases.

Tracked cleanup removes only exact indexed files, never directory descendants.
Push obtains its pruning index after remote selection and local-only approval;
child-project boundaries are acquired after these choices too. Exercise
index additions/removals and new gitlinks during both prompt paths, plus fresh
reader failures and cancellation, with `tests/push-pruning-index-freshness.test.ts`.
Never use a pre-prompt index snapshot to delete a sole remaining library copy.
Verify that CLI push and pull combine overwrites and permanent removals in one
decision, including for projects without profiles. Inspect the missing staged
file, changed index, declined cleanup and newly registered child cases in
`tests/workflows.test.ts` and redirected input in `scripts/verify-pack.mjs`.
Registration returns a context without boundary state; workflows complete it
only at the use point (after registration for add, approval for push, Git for
pull). Preserve this type distinction and the single useful scan checks in
`tests/workflow-boundary-startup-resources.test.ts`; do not omit fresh checks
merely to avoid discarded startup scans.
An ordinary library directory that conflicts with an indexed file causes a
preserving type-conflict error before payload copying. Protected nested projects,
metadata, links and special files retain their skipped behavior. Inspect both
mirrors: an indexed file may have become a worktree directory containing an
unregistered child repository whose library mirror has no Git marker.
`tests/pruning-conflicts.test.ts` verifies library-only descendants survive local
push/pull and a remote fast-forward; completed Git updates remain on failure.
`removeTrackedLibraryPaths` reads the library's top-level entries once per cleanup
and lazily snapshots safe directory prefixes to skip absent indexed subtrees
even when an ancestor contains other payload. Validate each absent spelling once
to reject Windows short aliases; possible removals retain live containment,
nested-project, type and link checks. Snapshots are not shared across commands.
Indexes with fewer than 16 entries keep top-level-only snapshots to avoid
unamortized ancestor/boundary inspections. Retain a small-index regression;
benchmark dense removals as well as sparse libraries before tuning this tradeoff.
Directory and absent-path cache keys preserve exact spelling: distinct native
Windows directories can share a JavaScript lowercase key. The Unicode pruning
regression in `tests/pruning-unicode-identities.test.ts` verifies each directory's
snapshot is independent and unrelated payload survives.
`tests/pruning-shared-prefix-resources.test.ts` checks shared-prefix work,
protected directories, late boundaries, cancellation/errors and fresh operations.
`tests/pruning-resources.test.ts` measures filesystem
calls on sparse libraries and tests mixed removals, casing, aliases, cancellation
and errors. A worktree-only nested repository with no matching library payload
does not produce a phantom skipped-payload warning; configured boundaries retain
their skipped reporting.
Registration errors should point to lazy-registration commands (`add`, `push`,
`pull`), not require reinitializing a non-empty library.

First-use remote association must create an absent marker exclusively after
selection. `tests/marker-concurrent-registration.test.ts` creates valid or
unfinished markers during the remote prompt for add/push/pull; preserve the
newer marker, config and payload, and fail before reporting an association.

Initialization retains an existing empty destination's directory identity,
ownership, Windows ACLs, and POSIX permission bits. Choices are collected before
publication, followed by identity/emptiness validation and exclusive creation of
directories and markers. Partial publication is preserved and reported on failure;
check cancellation, conflicting late entries, and original-directory replacement.
Only a previously missing destination uses sibling staging and rename. Check the selected worktree identity after registration choices and before saving configuration. Exercise replaced and redirected directories with both publication paths in `tests/init-worktree-identity.test.ts`.
Validate the complete selected registry before either publication path. Distinct
native Windows project names can collide under configuration comparison; reject
that batch before populating the destination, while permitting declined local-only
projects to be excluded. `tests/init-project-identity.test.ts` covers both cases.
Before that rename, reject a destination created during the prompts. Capture
staging identity and recheck it with safe ancestors before stage mutations,
publication and cleanup; do not delete a replaced or redirected staging path.
`tests/init-late-destination.test.ts` models POSIX replacement semantics on Windows
and uses native behavior on POSIX. `tests/init-staging-identity.test.ts` checks
directory/link/ancestor replacement on both continuation and cancellation.
Use `tests/init-directory-permissions.test.ts` and initialization failure tests.

If config saving fails after initialization publishes its library directory,
preserve the directory and report its location. Do not recursively roll it back:
another writer may already have placed data there. The unpublished staging path
is cleaned on failure only after its identity and ancestors are revalidated.
`tests/init-failure-preservation.test.ts` covers new
and pre-existing destinations, both init modes, injected late data, and real
config-file type failures.

Check exact project identity across Git output parsing and portable configuration: remove only Git's output terminator, preserve whitespace/newlines in POSIX roots, and reject a literal POSIX backslash when normalization would select another project. Local fetch URL spaces must also survive marker round-trips. Bulk push previews must list only eligible regular files with accurate counts and size; link omissions are reported. Add, push and pull share copy planning in `syncCopies`: validate all destinations and confirm differing files, then leave identical library files and timestamps untouched. These paths have POSIX-specific regression tests as well as Windows coverage.

Git path output and directory discovery share `decodePathBytes` in path-policy.ts. Validate UTF-8 before decoding; a raw invalid byte filename must never alias a legitimate Unicode replacement-character filename and cause the latter's payload to be pruned. Exercise native byte filenames on POSIX and valid/invalid byte buffers on both platforms. Canonical roots, Git directories and the implicit working directory must also preserve native path bytes. Exercise the sibling-directory fixture in `tests/canonical-path-encoding.test.ts`.

Also validate strings before filesystem or marker encoding: escaped unpaired
UTF-16 surrogates in JSON are valid JSON syntax but cannot preserve path identity.
`isWellFormedUnicode` rejects these in configuration roots, project paths,
configuration overrides, payload safety checks and remote URLs. Valid replacement
characters and non-BMP characters remain supported. Check configuration/project,
marker, path-policy and filesystem tests for both rejection and round trips.

Check native path identity beyond decoding: `assertSafePath` rejects Windows short-name aliases after inspecting links, including the existing prefix of a missing destination. Case differences and literal tilde filenames remain supported. `getProjectBoundaries` applies `relativeProjectPath` to indexed gitlinks before mapping them, so a literal POSIX backslash cannot redirect an uninitialized child's boundary and expose its payload to pruning. Initialization home expansion must preserve significant input spaces. Exercise these paths using the filesystem and workflow regressions; Windows short-name tests require a volume with 8.3 naming enabled.

Payload selection and bulk discovery use `payloadPathIdentity`. Windows case
aliases must not produce duplicate copies or false new-file prompts. Trace
`checkoutTrackedPathMatcher` and `caseInsensitiveCheckout` from both index
read paths. A checkout on a case-insensitive volume must protect staged files
and indexed ancestors through alternate spellings, even with Git ignorecase
disabled. Use `tests/payload-planning.test.ts` and `tests/git-index-resources.test.ts`
to check mixed volumes, composed names and case-sensitive siblings. Verify
that all case variants of metadata segments stay reserved.
Bulk push recognizes known library candidates before running new-addition checks;
known candidates still receive the shared refresh eligibility and copy-plan checks. Recheck the approved source file states and current Git ignore rules before any tracked cleanup or copying. Verify changes during the new-file and overwrite prompts, an eligible retry, explicit add and refresh of known ignored files in `tests/push-ignore-changes.test.ts`.
`tests/push-discovery-resources.test.ts` measures the redundant inspections and
checks mixed new/known files, type changes, nested projects and junctions.
Keep links out of Git file listings. Git for Windows can expand a junction
into its children. Check that discovery still offers real siblings, hides
ignored links and never presents files beyond a link. A Windows bulk push
must stop if a junction has replaced a known file, even when ignored. Exercise both directions
of tracked cleanup on volumes with different case rules in `tests/payload-planning.test.ts`.
Check changed and identical existing payload, overlapping explicit selections,
and preservation of distinct case-sensitive POSIX files.
`collectSelectedFiles` processes ancestor directories first and reuses completed
walks within one call. Explicit selections stop before inspecting descendants of a reserved or child-project boundary. Walks validate ancestors even for missing roots, classify ordinary leaves from directory entries, and recheck directories before descending. Exercise cancellation in a wide directory and stale directory entries in `tests/traversal-metadata.test.ts`. `tests/selection-traversal.test.ts` measures directory reads and checks
that overlap never hides invalid selections; do not cache across commands.
Completed-walk membership follows candidate ancestors in a Set rather than
comparing every pair of selected directories. The resource regression in
`tests/selection-membership-resources.test.ts` checks disjoint selections,
cross-operation freshness, and case-sensitive directory identities.

## Project profiles and discovery

Trace `profileWorkflow` in `src/core/workflows.ts` through `src/core/profiles.ts`,
`src/core/profile-files.ts` and the configuration validator. Check explicit
version 2 adoption, separation by project, the reserved `.repo-lib-profiles`
directory, invalid IDs, duplicate names, archived profiles and root checkouts.
Existing payload is shared. Review which version an add, refresh or restore
can read and where it writes. Exercise stale selections, aliasing, new tracked
paths, changing ownership, a busy workspace lock, hidden overrides and
file/directory conflicts. Tracked cleanup includes inactive and archived copies
and checked approvals must stay independent. Follow cancellation and interrupted
switch rollback through the CLI and desktop, including a newer worktree edit
during recovery. Use `tests/profiles.test.ts` and `tests/desktop/smoke.mjs`.
Check `tests/payload-planning.test.ts` for metadata-only commands, stale
selection and a fresh shared layer on each side of approval. Both profile
views may share one walk within a single stage of a switch.

Desktop `discoverWorkflow` includes only new untracked non-ignored files.
Check staged additions, known versions, stale results and nested boundaries
in `tests/proactive-sync.test.ts`. CLI `push --all` still refreshes existing files.
Review `tests/discovery-concurrency.test.ts` for an ignored parent with an
indexed child, ignore exceptions and directory replacement. Check that the
index filters candidates before `check-ignore --no-index` and that Git still
checks each leaf.

## Pull walkthrough and acceptance route

The copy decision must use the captured destination state to determine whether an overwrite needs approval. Exercise a file appearing during planning in `tests/workflow-copy-snapshot.test.ts`. Files of different sizes require no content reads.

Planning must validate both sides before content comparison, even for identical
files omitted from the copy plan. `tests/pull-planning-source-boundaries.test.ts`
inserts a source junction or nested repository after scanning;
`tests/workflow-planning-nested-boundaries.test.ts` checks both mirrors and Git
file/directory boundaries across all commands, requiring zero protected comparisons.
Recheck mapped library identity from the configured library root after prompts,
before marker/config registration and pruning, after planning, and before each
copy. A project-level check excludes its own root and cannot detect a new `.git`
there or above it. `tests/workflow-library-root-changes.test.ts` creates real
repositories during remote selection, overwrite approval and local-only push
confirmation, preserving indexed library files, both payload copies and absent
markers. Include a Git directory or gitfile at the configured library root for root and descendant projects, as in `tests/workflow-library-git-root.test.ts`. These checkpoints do not lock out writers between checks and mutation.
`tests/workflow-library-publication-boundaries.test.ts` covers bulk approval and
new mapped-root repositories between copies: retain the first completed copy,
stop before the second, and never report command success after the boundary error.

Resolve the full symbolic HEAD and remove only its `refs/heads/` prefix to read
the exact branch configuration. Git's abbreviated symbolic names can change
when a tag shares the branch name. `tests/git-branch-identity.test.ts` exercises
same-named tags, slash-containing branches, actual fast-forwards, and symbolic
HEAD outside the branch namespace.

Trace `src/cli.tsx`'s pull dispatch through `WorkflowApp` to `pullWorkflow` and `activeProject`. Resolve config, roots, remote marker selection/validation, and registration side effects before the busy operation. `pullFastForward` runs preflight and awaits shell-free `runGit`; failure rejects through the UI workflow. After successful Git, `pullWorkflow` reads the index again and plans removals and copies together. Check confirmation, revalidation of Git and both trees, approved cleanup, then payload copying. Declining after the fast-forward must preserve library data and report the completed Git update.

For desktop Restore, compare the live upstream ref with HEAD and verify that
a current or ahead checkout skips Git approval. A failing remote, preflight or
divergence stops overlay. Inspect the reviewed commit, paths and URL, the
pinned merge target and local snapshot checks after approval. Include an
ignored path in the way of an incoming addition and a valid Git file-to-folder
transition. Verify the write lock is taken for the merge after confirmation. Use
`tests/proactive-sync.test.ts` with real local remotes.

The Git update uses separate fetch and merge commands because `git pull` does
not expose `merge --no-overwrite-ignore`. Verify ignored file and directory
collisions abort before branch changes, library pruning, or overlay. Fetch uses
the selected URL and upstream source ref without recursive submodule fetching;
merge is explicitly fast-forward-only, without autostash or squash. Cancellation
is checked between subprocesses. A completed fetch may remain after merge failure.
Use the collision regressions in `tests/git.test.ts` and `tests/workflows.test.ts`.

Before fetch, verify the selected URL survives Git's repository-argument
interpretation using ls-remote --get-url (no remote contact). A URL that is also
a remote name, or the output of one insteadOf rule that matches another rule,
must not fetch a different repository. Git tests cover actual wrong-repository
fast-forwards before the guard, unchanged HEAD/FETCH_HEAD after rejection, and
successful ordinary rewrites, secondary fetch URLs, and relative local paths.

Pull preflight resolves its root once within that call and validates only the
configured upstream remote, sharing raw/expanded URL checks with full remote
discovery. Public standalone Git readers still resolve roots freshly; there is
no cross-call cache. `tests/git-preflight-resources.test.ts` checks process counts
stay constant as unrelated remotes increase, selected URL changes are detected,
and dirty tracked state retains priority. Full workflow association still reads
all remote choices, so preflight timings are not whole-pull speed claims.

Use the existing `tests/workflows.test.ts` case **fast-forwards from the associated remote before restoring payload** as the starting fixture: real repositories and a local bare remote, explicit `configPath`, `FakeUi`, and synthetic `.env` bytes. It checks restored payload, cancellation with updated tracked source retained, and an upstream change that makes `.env` tracked and removes its library copy. Combine with dirty/detached/mismatched/diverged preflight cases in `tests/git.test.ts`, then examine overlay failure boundaries beyond this happy-path fixture.

Acceptance evidence should show the expected Git revision/content, index membership, worktree bytes, library bytes or absence, and UI error/success for each relevant branch. A declined overwrite must preserve differing worktree bytes while describing the completed Git update. A failed fast-forward must not overlay payload. Use README's pull, safety, and exit-code claims plus AGENTS.md as policy anchors. This route is a walkthrough; no test is claimed executed simply because it is listed here.

Pull plans only missing or differing payload. `tests/workflow-io.test.ts` measures
actual comparison bytes for identical, differing, and missing destinations: an
existing pair is read once, and identical destinations retain their timestamps.
Keep full conflict validation and confirmation before copying the planned files.

Copy plans also capture source and destination file state before comparison.
After planning and approval, all nonempty copy plans also read a fresh Git index
before any copies begin. `tests/workflow-index-changes.test.ts` stages exact
payload or an ancestor gitlink during approval for add/push/pull and checks that
the entire plan stops. Unrelated staging remains allowed. For preflight
reuse, verify the index, Git entry and configuration still match the locked
read. Change each during approval or cleanup. See
`tests/push-pruning-index-freshness.test.ts`. Pruning requires a fresh index
before copying. This check does not lock the index against later changes.
`tests/workflow-changed-files.test.ts` changes either side during approval and
creates an initially absent destination: all commands must reject the stale plan
before starting copies. `tests/atomic-file.test.ts` covers changes during staging,
replacement, deletion, and same-size edits with restored modification times.
Check both plan-wide validation after approval and per-file validation before
staging and replacement. Metadata checks are not cross-process locks or a
power-loss durability guarantee; retain the documented concurrency limitation.

`WorkflowApp` batches synchronous message bursts before merging them into its
history, avoiding a growing-array copy for every listed file. It still retains
and displays every message in order. UI tests check ordered complete output
across async boundaries, warnings, success, errors and final-frame exit; do not
replace complete list output with a bounded history as an optimization.

Each prompt subtree uses its unique prompt ID so consecutive Select prompts
cannot reuse selected state. `tests/workflow-prompt-identity.test.tsx` requires
fresh choices for matching/different option sets and verifies separate remote
markers during real-repository initialization.

Filesystem traversal/selection/pruning, Git payload results, and push candidates
share `sortPayloadPaths` in path-policy.ts. It encodes one UTF-8 key per input
instead of allocating buffers for each comparator invocation. Preserve byte
ordering (which differs from UTF-16 ordering for non-BMP names), stable duplicates,
and input immutability. `tests/filesystem-sort-resources.test.ts` checks linear
encoding work and Unicode order through filesystem consumers.

`createNestedProjectMatcher` prepares lexical boundary membership once per walk,
selection, pruning, or bulk-push discovery call and checks candidate ancestors, avoiding a full
boundary scan for every file. It does not cache filesystem observations or survive
between operations. `tests/nested-boundary-matcher.test.ts` compares it against
the existing containment policy (including Windows drive/UNC/case behavior),
bounds normalization work, and verifies protected payload and refreshed boundary
sets. Keep all live link, .git, and copy-state checks.
`tests/push-boundary-resources.test.ts` checks bulk discovery scales without a
file-by-project scan, respects sibling prefixes and refreshes changed registered
boundaries on the next command. Timing benchmarks must identify whether they
measure preview/cancellation or actual payload copying.

Prompt cancellation must attach to the pending promise when it is created,
independently of the last rendered prompt. `tests/workflow-exit.test.tsx` sends
Ctrl-C during transitions to text/select/confirm prompts, checks exit 130 and
checks abort-listener cleanup after both answers and cancellation.

## Effective configuration

Payload replacement receives both project roots and rechecks source and
destination nested Git boundaries before and after staging. Exercise the same
checks for profile overrides and recovery, including a new Git marker at the
library root outside the project mirror. Atomic-file tests
and `tests/copy-source-boundaries.test.ts` create .git files/directories during
staging and verify existing or absent destinations remain untouched and temporary
files are cleaned. `tests/workflow-boundary-changes.test.ts` creates boundaries
in either mirror during approval for add/push/pull; the whole plan must reject
before even an earlier unrelated file is copied. Source containment, the current
project's own .git, and unrelated child repositories also have acceptance cases.
These checks reduce race windows; they do not lock out external filesystem writers.

`tests/traversal-metadata.test.ts` replaces a discovered directory with a link
before descent. Check that discovery revalidates the child and stays in the root.
`tests/traversal-cancellation.test.ts` aborts during directory reads for init,
add, push, pull, and list. Discovery and payload walkers must stop before child
reads, preserve payload, and propagate cancellation. Initial cancellation and
cancellation after init directory input must not create roots or configuration.
`tests/traversal-missing-root-cancellation.test.ts` checks cancellation during
the initial missing-root inspection: an empty result still needs a completion
checkpoint after asynchronous I/O.
`tests/list-completion-cancellation.test.ts` covers the final worktree-boundary
inspection: list must check cancellation before emitting or returning its result.
Pruning's directory inspection passes the same signal into its walker.

Follow cancellation through project Git reads and pull preflight too, including
root resolution, index/gitlink queries, remote selection and URL interpretation.
`tests/git-read-cancellation.test.ts` checks no later subprocess starts after
cancellation and all started children close before rejection. Parallel startup
and preflight use `drainAll` to retain that lifetime guarantee on failure.
`tests/comparison-cancellation.test.ts` checks bounded reads and handle closure
during add/push/pull comparisons, including short reads. Neither cancellation path
may advance to payload copying; full command rollback remains unsupported.
`filesEqual` caps its first buffer at 64 KiB and requests the file size plus one byte for smaller files. This checks actual EOF and bounds the allocation for small files. A full probe can return to normal block sizes if the file grew. Files over 128 KiB use larger blocks after the first block matches. Each later buffer is capped at 1 MiB and the
remaining initial size. Two active buffers total at most 2 MiB; the discarded
initial pair may remain until garbage collection. `tests/comparison-resources.test.ts`
checks fewer reads, unchanged small/early-mismatch work, adaptive block boundaries,
short reads, cancellation after growth, and drained failure cleanup. In-flight
cancellation can finish one bounded read per file; preserve the first-block bound
and do not substitute timestamps or hashes for exact content comparison.
Large synthetic-buffer preservation assertions use native byte equality in this
suite and workflow-io tests. Generic deep object equality can spend seconds
enumerating buffer entries and obscure cancellation timing; retain exact byte,
read-count and handle-lifetime assertions without extending test deadlines.

First-use registration passes the loaded configuration to `saveConfig` as its
expected prior value. Compare current settings before staging and immediately
before replacement; reject changed roots/projects, malformed contents, or a
removed file without publishing the stale update. Formatting/key order alone
does not change settings. `tests/config-concurrent-registration.test.ts` covers
edits during remote selection for add/push/pull, edits during config staging,
and unchanged/reformatted success. Already-created remote markers remain after
this failure; payload synchronization must not start. This optimistic check is
not a cross-process lock and does not guard every configuration reader.

`assertConfigOutsideRoots` checks the effective config path and its canonical
target on load/save and before initialization creates directories. Keep config
outside both managed roots so it cannot overwrite source, become payload, or be
pruned. Exercise explicit/environment overrides and directory aliases. Remote
marker and configuration bytes must also be valid UTF-8 before decoding,
URL matching, or project mapping.

Configuration load/save validates a regular file before reading or replacement,
so a FIFO/device cannot hang a command or be replaced during registration.
`tests/config-file-types.test.ts` checks both paths using simulated special-file
metadata; ordinary and missing config paths remain covered by config-project tests.

Tracked-payload cleanup must preserve special entries both as exact indexed
names and within directory conflicts. `tests/filesystem-special-files.test.ts`
models FIFO/device metadata on Windows and checks push/pull leave the entry
untouched and report it as skipped. Never open a real blocking stream merely
to test its exclusion.

Exact indexed library links and junctions must be reported as skipped without
blocking unrelated payload synchronization. Validate ancestors before inspecting
the leaf with lstat; linked ancestors still fail. The filesystem and workflow
tests cover external sentinels and both push/pull consumers.

Trace `WorkflowOptions` -> `getConfigPath` -> `loadConfig` -> workflow consumers. `configPath` takes precedence over `REPO_LIB_CONFIG` in the supplied environment (or process environment); empty explicit values fail. Without an override, platform selection uses APPDATA/home fallback on Windows, Library/Application Support on macOS, and XDG_CONFIG_HOME/home fallback elsewhere. Distinguish the function's process-cwd path resolution from `WorkflowOptions.cwd` and init's home expansion. Test overrides must actually reach every caller; never rely on the personal default config.

Inspect schemaVersion, canonical absolute roots, unique normalized portable project paths, load-time canonicalization, and config replacement/permissions. Saving sorts projects by UTF-8 bytes; loading accepts legacy locale-dependent orders without rewriting the file. `tests/config-locale.test.ts` checks English/Swedish orders, optimistic saves and real first-use registration while retaining identity validation. Compare injected `env`, `platform`, and `homeDir` test options with the real CLI (which invokes workflows without those injections). These options are not all public CLI flags. Use `tests/config-projects.test.ts` and `tests/helpers.ts` for unset/empty/invalid/overridden cases.

Follow Git's separate environment path: `runGit` clears repository-local environment variables (including alternate index, Git directory, worktree and injected local config), retains transport/authentication and global configuration, and sets `GIT_TERMINAL_PROMPT=0` and `LC_ALL=C`; workflow config `env` is not a general Git environment override. Trace branch/upstream config, multiple fetch URLs, reserved marker validation (regular files only and exactly one URL line), and repository-root resolution through their consumers. Record setting names and synthetic values, never real credential-bearing URLs. There is no server deployment, database, queue, or configuration hot-reload service in this repository; mark those systems inapplicable unless the architecture changes.

When checking the configuration location, verify both the resolved target and its entry in the canonical parent. Saving replaces that entry even when the target itself is outside managed roots.

Trace `repo-lib workspace` and `desktop/switcher.ts` through `desktop/main.ts`
and `workspaceWorkflow` to `loadConfigFile` and the shared write lock. Check
that listing a single configuration leaves it unchanged and that only an
approved add, rename or encrypted setup converts it to a list. Use `tests/workspaces.test.ts`
and `tests/desktop/workspaces.mjs` to switch between same-named projects during
a review. Verify that stale approvals, search results, pins and session activity
cannot cross workspaces. Check logs for private names. Test disconnected drives
and overlapping roots including archived pairs. Only identical encrypted roots
with the same vault ID and distinct members can be shared. Exercise
`tests/vault-config.test.ts`. Search for a name and a folder
on later pages, then unarchive a result without switching. Trace replacement
and additive imports, profile upgrades and registration through the final write.
Redirect an archived root and recheck physical and registered locations, the
configuration path and adjacent lock before publishing a backup or new roots.
Verify inactive entries survive and export includes only the selected pair.
Check that the desktop installer protects every root and blocks relaunch into
a build without the required workspace list and encrypted format support.

Configuration loads validate the stored project registries once, then canonicalize
only the selected roots on use. Do not pass the already-validated projects through the creation
sort when returning their original order. `tests/config-load-resources.test.ts`
measures eliminated key encodings and retains invalid-project and root-alias checks.
Project membership compares normalized portable identities using Windows lowercase
keys. Those keys are not a complete model of volume-specific native case rules.
Before consuming an active Git root's mapped paths, both activeProject and
resolveCurrentProject must call assertSafePath against the configured worktree.
On differing component spellings, it verifies canonical containment independently
of JavaScript/path.relative folding, including missing destination tails.
Only drive-letter casing can use the spelling fast path: Windows directories
can explicitly enable case sensitivity, making ASCII a/A distinct too.
`tests/windows-case-sensitive-paths.test.ts` uses isolated fsutil-enabled fixtures;
ordinary existing case aliases still require and receive native canonical proof.
Before library access, assertRegisteredProjectIdentity also verifies differently
spelled registrations in both roots. Source aliases must not select distinct
case-sensitive library mirrors, including a missing alternate mirror. Reject
ambiguous association instead of automatically merging or remapping private data.
`tests/workflow-native-project-identity.test.ts` verifies all four active-project
commands preserve another project's library, while ordinary aliases still work.
`tests/workflow-native-root-identity.test.ts` protects tracked source from an
outside sibling's index; `tests/windows-native-identity.test.ts` covers shared
copy guards, missing roots, aliases and file/directory selection collisions.
Selections and push candidates reject distinct native identities behind colliding
keys before dropping an entry; real aliases remain supported. Keep the
`tests/push-native-identity.test.ts` bulk-discovery and cross-mirror cases.
Nested-project discovery validates every entry, constructing absolute paths only
for actual descendants; it retains component boundaries, root `.` and locale
ordering. `tests/project-registry-resources.test.ts` measures path mapping work
and checks invalid unrelated entries, Unicode/whitespace, prefixes and casing. `list` reuses registered descendants from the resolved project while obtaining current Git boundaries.

## Terminal and error evidence

`readBlock` returns a partial block only after observing EOF. Matching partial
final blocks need no extra EOF reads in `filesEqual`; retain checks for full
blocks, forced short reads, differences, cancellation and drained cleanup.
`tests/comparison-eof-resources.test.ts` measures saved reads without claiming a
substantial whole-workflow speedup.

Add/push/pull and profile switch planning check up to 48 paths for metadata and compare up to
four pairs at once. Results remain in input order. Wait for all started work to
finish before prompting or copying. Recheck state, index and boundaries after
approval. Keep publication sequential and recheck both sides after staging,
including Git ownership of the library and its ancestors. Comparisons use up
to eight comparison file handles and eight active buffers of at most 1 MiB each.
`tests/workflow-planning-resources.test.ts` checks bounds, unchanged payload and
failure/cancellation drainage across all three commands. Use
`tests/payload-planning.test.ts` to check profile planning, subsequent edits,
project check ordering, cancellation and workspace changes. A missing parent
ends inspection. Refresh must preserve blocked payload at any depth while
Restore must reject the conflict before writing. Benchmark results for
planning are workload-specific, not a universal fourfold command speed claim.
`captureCopyState` drains both started file-state reads before propagating an
error; `tests/copy-state-drain.test.ts` delays the sibling inspection to verify
that a rejected source inspection cannot escape the plan's drainage boundary.

Keep the shared request definitions in `src/core/requests.ts` independent of
filesystem and Git code. Help, version and invalid usage return before loading
Ink, React or workflows. Use `tests/cli-startup.test.ts` and
`tests/cli-streams.test.ts` to check startup and prompt routing. In a terminal,
workspace switch, archive and unarchive use line output. Workspace add and rename
retain the approval prompt for conversion. Check the distributed commands too.

Follow `status` through `src/cli.tsx`, `inspectProjectWorkflow` and
`src/ui/status.ts` using `tests/cli-status.test.ts`. Check the active and
inherited files, 32 MiB budget and full comparison against the desktop.
Parse redirected JSON, including control characters in names. Distinguish a
completed comparison with differences from a failed command. Verify errors
stay on stderr and that no registration, fetch or payload writes occurred.
Overlap `--path` selections in `list` and `status`. Combine `--linked`,
`--changed` and `--check`. Check a large private file before a linked one,
a profile override, an empty result and a broken pipe. Trigger a storage
error outside the selected paths. Check both streams for private filenames,
including with `--summary`.
Counts must match reported rows. Only `--check` returns 3 for incomplete
or differing files. The write error takes precedence.

Use `tests/git-tracking.test.ts` and `tests/git-local-index.test.ts` for partial
clones and sparse indexes with missing objects. Check for incomplete listings
and unexpected fetches, including with a successful Git exit. Exercise missing
commits and secondary fetch addresses in `tests/desktop-remotes.test.ts`. Compare
the local counts shown by Repository settings with the live checks at Restore.
An absent promised commit must stop preflight before any transport runs.
Read remote and merge settings together. Exercise literal mixed-case branch
names with punctuation, valueless keys, duplicates and similar siblings.
Follow an inventory through `desktop/transfer-review.ts` and
`tests/desktop/transfer-review.mjs`. Search across hidden and archived files,
confirm a filtered transfer still includes every file, and cancel before
creation. Cancel again while one encrypted file is streaming. Verify staged
byte progress, ordered file completion and the absence of a published copy. Exercise cross-page preview navigation and same-page range selection
in `tests/desktop/review.mjs`. Select and clear all pages, including filtered
and grouped changes. Preserve individual linked conflict decisions. Switch
profiles after a failed reload and check that search results disappear.
Switch workspaces and verify activity paths and open previews disappear.
Restart with a locked encrypted workspace. Check that a failed unlock stays
private and a successful retry restores just the saved position.
Delay output in `tests/workflow-app.test.tsx`, hold Y across confirmations,
then approve the visible second review with Space and Y.

`src/core/concurrency.ts` preserves order while bounding async work and draining
started operations after failure/cancellation. Check that a workspace scan
shares four comparison slots across projects in arrival order and allocates
the read budget in each project's inventory order. Init scans four
repositories at a time. `getRemotes` reads literal URLs together. For rewrites, read raw and
expanded URLs concurrently for up to two remotes per project (at most sixteen
simultaneous Git children across init). `runGit` waits for close after errors, including abort,
so returning cancellation does not leave started children running during cleanup.
Use `tests/concurrency.test.ts` and `tests/git-remote-resources.test.ts` for real
process counts, cancellation, failure, ordering, and initialization integration.

Git remote discovery validates original NUL-delimited URL configuration. Test
both literal addresses and Git's get-url expansion. Repository settings may
reuse one view's branch and URL results. A pull must always check the selected
remote and upstream again. `src/core/remote-url.ts` shares validation
with markers without coupling Git to filesystem mutations. Check malformed
configured URLs, valid insteadOf rewrites, and rewrites that introduce new lines.
Keep significant URL whitespace when checking option prefixes: ` -remote.git`
is a valid local filename. `tests/remote-url-leading-spaces.test.ts` verifies
marker round-trips and a real local fetch. Remote names can themselves begin
with a dash; terminate get-url options before the name in discovery and pull
preflight. `tests/git-remote-name-options.test.ts` covers real fast-forwards
with names such as `--push` and `--all`. Exercise exact remote, branch and merge-ref names with significant Unicode spaces.

No telemetry is sent. Compare the desktop's in-memory activity with the bounded, local diagnostic log. Trace `DesktopStore.note` through storage, display, copy and confirmed clearing. Inject synthetic errors and malformed saved entries. Verify that raw text, paths, addresses, profile names and file contents cannot reach diagnostics or support links.

Operational messages flow through `WorkflowUi`. Check the choice of `WorkflowApp` or `runLineWorkflow` against the actual stream flags and command. Passphrase prompts require private terminal streams. Exercise listings on encrypted and plaintext workspaces, and keep JSON stdout free of prompts. A private terminal can prompt on stderr for encrypted JSON. Redirected streams require a protected key file. Check that each filename is written once, a redirected confirmation exits with a visible error, and a closed output pipe reports to stderr after cleanup. Exercise the final write and cancellation with `tests/line-workflow.test.ts`. Both use the same workflow failure and cancellation status mapping. Usage and bootstrap errors go to stderr in `src/cli.tsx`. Check a narrow captured output with the installed CLI. Follow filesystem/Git exceptions through `errorMessage` and error classes. `GitCommandError` keeps subprocess buffers internal. Inject synthetic remote output and check safe recovery advice and exit status in the terminal and desktop. Exercise new marker creation with a credential-bearing URL through both entry points. Verify that credentials, private paths and payload stay out of diagnostics and exported evidence.

Check busy-label cleanup in `finally`, duplicate workflow prevention, cancellation without an active prompt, and whether `WorkflowUi.signal` reaches Git pulls and filesystem checkpoints. Verify the final visible result corresponds to completed work; absent messages do not prove no files changed. FakeUi checks establish core decisions, while rendered frames and packaged process checks cover different boundaries. If interactive timing or another OS cannot be tested, name that gap.

In terminal choices, edit a path by component, change the filter around a
highlighted choice and try a paste across prompts. Hold Enter while changing
pages in a desktop list. Check focus without activating the new selection.

## Checks and guidance maintenance

Commands run from the repository root. Source of truth: package.json scripts, README development steps, and CI. Require Node >=22.13 with SQLite support for the CLI and the pinned pnpm 11 development toolchain, available Git, and the pinned packageManager (currently pnpm@11.15.1); refresh rather than upgrading. Dependency setup is `pnpm install --frozen-lockfile` when needed and authorized; preserve the lockfile.

For focused evidence, select relevant existing test files through the test script, for example `pnpm test tests/workflows.test.ts tests/git.test.ts` or `pnpm test tests/filesystem.test.ts tests/config-projects.test.ts`. The script runs Vitest; these selections are identified commands, not prior execution evidence.

`pnpm run check` runs the project gates from AGENTS.md and CI. It runs `pnpm run format:check`, `pnpm run lint`, `pnpm run typecheck`, `pnpm test`, `pnpm run coverage`, `pnpm run build`, `pnpm run pack:verify` and `pnpm run desktop:build`. Use the read-only formatting check during audits. Build recreates dist and prepack also builds. Package verification packs into a temporary directory, installs the tarball, and runs version, command help, status, workspace listing, profile, encrypted migration, reopen and verification, filtered status and exit codes, locked JSON, skipped-file and non-interactive transfer checks with synthetic config. CI also runs `pnpm audit --audit-level high` on Ubuntu with Node 24. Inspect security overrides in pnpm-workspace.yaml and revalidate advisory reachability before calling an affected development package an exploitable application defect. Installation and dependency audits can need registry access even though Git workflow tests use local remotes. Report environmental failures separately from product defects.

Trace the frozen install through `.github/actions/setup/action.yml` and CI. Verify
that Windows, macOS and Linux x64/arm64 packaging waits for the complete test
matrix. Follow `scripts/archive-desktop.sh` into `scripts/installers/`. Compare
installed resources with the packaged app. Check Windows setup and removal on
a disposable runner, the Mac package's fixed destination and extracted app's
signature, architecture and launch, and both Linux packages' versions, file
permissions and menu launcher. Only main uploads builds and checksums. Check
that `pnpm run pack:verify --output <archive.tgz>` exports only a verified
tarball and preserves an existing destination.

Review `.github/workflows/release.yml`, `.github/workflows/nightly.yml`,
`scripts/{nightly,prepare-release,release-assets}.mjs`, `scripts/{check,publish}-nightly.sh`
and `tests/release.test.mjs`. Only the stable draft and nightly publish jobs
need write access. Require the full matrix for the same commit, an unused tag,
eight installers, six updater archives and one CLI with verified checksums.
Check both channels' download links against the promoted files and verify that
the updater checks the matching archive and any required system package.
Check the app inventory and the original executable path after rollback and
after a successful update.
Check that Windows silent and elevated uninstall retain desktop data.
Exercise missing,
extra, linked and corrupt entries in synthetic fixtures. Stable and npm releases
stay manual. Scheduled nightlies check every 30 minutes and wait at least six
hours after any nightly publication. Only an explicit forced manual dispatch
may bypass that interval. Check both planning and publication for an unreleased
current main commit, verified remote sizes and hashes, and a respected pause
variable. Exercise late main changes, duplicate dispatches, draft retries and
preservation of the stable Latest link. Do not dispatch releases during an audit.

The single temporary installation used by the help, list and skipped-file smoke checks must retain the root `packageManager` pin; otherwise Corepack can resolve or download an unrelated version outside the checkout. The failed-pack cleanup regression disables Corepack networking and asserts the packing-command error, so an earlier script failure cannot masquerade as successful cleanup coverage.

Windows package verification must invoke the active pnpm JavaScript/executable
launcher or Corepack without cmd.exe. Percent sequences in paths can expand even
when an explicit cmd process was spawned with shell:false. The synthetic
`tests/pack-launcher.test.ts` disables Corepack discovery and checks literal
arguments, unsupported-launcher errors and staging cleanup. Absence of a safe
launcher must produce an actionable error rather than shell interpretation.

The pack allowlist must match root README/license/manifest names exactly, not by
prefix: package managers automatically include documentation variants even when
the manifest lists only the ordinary document. `tests/package-allowlist.test.ts`
uses actual synthetic archives to reject README.md.private, LICENSE.private and
non-compiled files under dist.

Tracked matching uses the per-operation index set directly on POSIX. Windows prepares its folded keys once. Disjoint selected directory walks and pruning conflict walks share their operation's registered boundary matcher.

Git membership reads use the same fresh, losslessly decoded index reader as
ordered path arrays without creating sorting keys for a Set. Keep byte ordering
for getTrackedFiles and pruning output. `tests/git-index-resources.test.ts`
checks zero sort-key encodings for membership plus staged/missing Unicode names.
Boundary-only reads skip decoding ordinary paths. When both membership and
gitlinks are needed, check that one staged index read supplies both and that
approval and Git updates trigger fresh reads. Verify ordinary filenames containing
the mode text, unmerged stages, record delimiters and malformed UTF-8.
Once a workflow has selected its Git root, subsequent Git commands bind to that
worktree and its own metadata. In `tests/workflow-git-root-changes.test.ts`, check
parent index and fetch isolation alongside linked and separate Git directories.
`tests/git-submodule-boundaries.test.ts` checks that parent fast-forward updates
the indexed gitlink without changing child checkout/payload, including with
submodule.recurse enabled; this behavior already passed before the audit changes.

Workflow tests use `tests/workflow-fixture.ts` for project pairs and command dispatch. Dispose each test sandbox with `await using` or its explicit cleanup after draining active work.

Test isolation starts in `tests/setup.ts` and `fixtureGitEnvironment` in
`tests/helpers.ts`: inherited `GIT_*` settings are cleared before applying synthetic
identity and disabling global/system configuration and templates. Fixture Git
commands rebuild this environment on every call, while tests may explicitly inject
settings into production consumers. The standalone package verifier applies the
same isolation in its own Node runtime. Check `tests/helpers.test.ts` for foreign
repository and injected-configuration regressions; never use personal repositories
as negative fixtures. `tests/filesystem-cancellation.test.ts` interrupts actual
pruning between entries and during directory inspection. Both push and pull must
pass the signal into cleanup, preserve completed removals, retain unstarted entries,
and avoid success after cancellation, including when no payload remains.

Coverage currently targets core code with 90% lines/functions/statements and 85% branches; it does not certify CLI/UI coverage. Preserve thresholds and Windows/Ubuntu with Node 22/24 CI coverage. One local platform is not the full matrix. Skill-only authoring needs content/link/diff validation; an audit or full project suite is not implied by skill creation. Commit gates still apply if committing is requested.

Directory-link fixtures must succeed before their safety assertions run. Tests use
junctions on Windows and symlinks on POSIX; do not catch setup errors and return
a passing result. Explicit platform conditions and reported 8.3-volume skips
remain distinguishable from executed checks.

Cross-check README command examples, HELP_TEXT, relevant comments, root/nested AGENTS.md, this skill and its references, manifest scripts, compiler output, CI, and pack allowlist. Inspect duplicated or conflicting guidance at its authoritative source. Record discrepancies as candidates with the exact claim, contrary evidence, consequence, and unresolved intent; don't silently rewrite policy to match implementation. For authorized fixes update only affected guidance with the correction. No report, PR, publish, or source change is authorized merely by this map.
