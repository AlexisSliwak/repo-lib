# Project goal

`repo-lib` preserves private, machine-local, untracked project files in a separate
encrypted or legacy plaintext library and restores them beside source managed by Git. Prioritize
preventing data loss and accidental secret exposure over sync convenience. The
library is not a tracked-source backup or a secret manager; never commit or
publish real library payload. See [README.md](README.md) for command semantics.

## Boundaries that must survive changes

- The **worktree root** contains projects; the **library root** mirrors their
  relative paths. Keep canonical roots non-overlapping and operations inside the
  intended project. Never traverse symlinks, junctions, `.git`, or nested project
  boundaries, including submodules and linked worktrees.
- A **workspace** pairs one worktree with a library view. Keep all roots
  disjoint, including archived pairs, except for the exact same encrypted
  library path and vault ID with distinct member IDs. The CLI and desktop share the active selection.
  Ask before converting a single configuration to a list. Preserve other
  workspaces on every write and export only the active pair. Switching changes
  selection without syncing files. Invalidate old reviews and private results
  even when the new workspace has the same project names. Check registered
  and resolved roots, configuration and lock before writing. A disconnected
  drive must allow listing and switching to an available workspace.
- Default to encrypted setup. Convert plaintext only by reviewed, verified
  copy to a new destination. Preserve the original. Keep credentials and
  private results out of configuration, logs, Git, arguments and drafts.
  Protect automation files outside all registered roots. Keep the key cache
  in the main process and invalidate stale operations on lock or selection
  changes. A passphrase unlocks the entire vault. A worktree starts private.
  Only a reviewed share and join link a saved base file. Never auto-join,
  overwrite a private slot or link profile overrides and restore addresses.
  Choose a shared file before registering a new checkout. Review registration
  and its restore address separately from the link. Canceling a picker never
  registers a project. Detach keeps the current bytes. Tracked cleanup removes only that binding.
  Keep ordinary files in checkouts. Linked sync reviews both directions
  against the member's own encrypted last match. Never infer a winner from
  timestamps, propagate deletion, update Git or write to another checkout.
  Leave conflicts and unknown differences for a single-file choice and
  fresh approval. Report native restores even if vault publication fails.
  Keep `vault verify` read-only. Check this member’s files, profiles and
  restore addresses, and reject stale results before announcing success.
  Never include filenames, credentials or contents in verification totals.
- Use `src/core/vault-io.ts` for logical library operations. Keep physical
  checks outside the virtual view. Do not read a live SQLite database via
  unrelated file descriptors. Scope each session to its async operation.
  Finish review before taking the configuration lock, then acquire one
  database writer. Recheck the sealed snapshot, roots, membership, selection,
  Git and file state. Publish ciphertext, references and a fresh seal together.
  Reject stale approvals. Keep enrollment and profile registration recoverable
  if the configuration save fails. Git, checkout and config writes have
  separate recovery rules. See [the verified protocol](verification/vault-protocol.md).
- **Tracked** means present in the Git index, including staged additions and
  indexed files missing from disk. Check native case aliases even on POSIX.
  Reserve metadata segments in every letter case. Never copy tracked files as payload.
  `remote-repo.txt` is reserved fetch-URL metadata, never payload. Reject
  addresses with credentials or hidden parameters before creating a marker.
  Keep raw Git errors out of terminal output and desktop diagnostics.
- `init` registers projects without importing payload. `add` explicitly selects
  untracked files, including ignored files. Default `push` refreshes existing
  payload and preserves library files missing from the worktree; `push --all`
  discovers only non-ignored additions and requires confirmation before copying
  them. Recheck reviewed additions and ignore rules before tracked cleanup.
  Desktop **Discover new** is additions only. Exclude ignored, tracked and
  already stored files. Leave refreshes and tracked cleanup to the sync actions.
  Do not turn missing source files into library deletions.
- Keep the library outside every Git checkout. Shared files remain in the project
  mirror. Reserve `.repo-lib-profiles` for profile overrides with validated IDs.
  Approve the first profile before adopting version 2. Require a separate
  review for project archives in version 3. Unarchiving the last project
  returns to version 1 or 2 according to the profile registry.
  Preserve the registry when adding projects. Never reinitialize
  over a configuration. Archive inactive profiles without deleting their files.
  Verify hidden, stale, tracked and conflicting paths in every affected scope.
  A profile switch is a single reviewed change. Protect unsaved edits, check
  the index and saved versions again, update the selection last and report
  failed recovery.
  Review tracked cleanup by scope, including inactive and archived copies.
- Keep archived projects as protected boundaries with their files, profile
  selections, restore addresses and links. Exclude them from registration,
  active scans, transfers and sync until unarchived. Vault verification still
  covers the member's saved files. Preserve the original registry alongside
  plaintext migration when it contains archived projects. Re-clone only an
  absent checkout from its verified address. Reconnect an already moved
  checkout by verified copy into separate storage. Check every profile against
  the new Git index. Preserve the old entry and links. Require a new review to
  reuse an identical complete copy. Neither operation restores private files.
- Use encrypted backups for encrypted workspaces. Include only the active
  member and turn links into independent copies. Never silently export
  plaintext. Service cancellation between encrypted chunks and report staged
  bytes separately from completed files. Legacy backups contain plaintext. Review the projects, restore addresses and
  destination. Include shared, inactive and archived copies. Check the matching
  Git indexes and verify contents before activating a separate imported library.
  Filtering the transfer preview only narrows the displayed inventory.
  Keep preview metadata separate from the manifest and transfer every reviewed file.
  Preserve the former configuration and library. Never restore into a checkout
  as a side effect of import. Report private folders left by interrupted work.
- Remote-backed `pull` requires clean tracked state, an attached branch, and a
  matching upstream URL. Desktop Restore checks the live branch and requests
  Git approval only for a genuine incoming fast-forward. Preserve local-ahead
  commits. Divergence, unavailable remotes and failed Git updates stop overlay.
  Re-read tracked paths after Git updates. Reject type conflicts and confirm
  differing overwrites on `add`, `push` and `pull`. Review tracked removals
  alongside overwrites on `push` and `pull`, even without profiles. Recheck the
  index, files and project boundaries after approval. Prune approved tracked
  copies before copying. Apply only checked desktop changes. Leave unchecked
  library copies eligible for later cleanup.
  Cancellation after Git updates does not undo Git. Keep local-only warnings
  explicit about tracked source not being backed up or restored.
- Keep `restore` separate from `pull`. Review private copies, including
  creations, against the local index. Never fetch, register or clean up
  tracked copies in this flow. `remove` requires explicit approval for one
  effective saved copy and leaves the checkout and other members alone.
  Recheck the binding, active scope, fallback, index and both copies.
  Keep `diff` interactive and bounded. Revalidate after approval and escape
  control characters before showing private text.
- Desktop clone reserves a new checkout and mirrored library entry. Keep each
  project's approved restore URL independent of its named Git remotes. Changing
  a branch upstream requires a separate confirmation and must preserve HEAD.
  Recheck the exact selected remote name and fetch URL after approval.
  Repository settings must stay offline even for partial clones. Local
  ahead and behind counts never replace Restore’s live branch check.
- Desktop browsing and `repo-lib status` compare only the effective saved files
  with a registered checkout. Never fetch, register, discover additions or
  modify payload during a check. Keep `status --json` machine-readable on
  stdout, with errors on stderr. Never include contents in the status report.
  Apply `--path` to the validated inventory, never to filesystem traversal.
  Select paths and linked files before spending the comparison budget.
  JSON counts must match the emitted rows. Only `status --check` returns 3
  for differences or incomplete comparisons in the selection. Keep filenames
  out of `--summary` and private paths out of filtered report errors.
  Keep all-project reports ordered and include unavailable projects in
  incomplete checks. Check the workspace before each desktop batch and
  before releasing a buffered CLI report. Preserve operational errors and
  cancellation. Refuse incomplete sparse
  indexes without fetching. Never fetch just to check a local commit.
  Keep search results in memory. Revalidate both copies, scope and Git index
  before showing private contents. A comparison never grants approval. A new
  review may preselect only the same file, scope and action when launched from
  a comparison. **Limit to matches** may only uncheck changes. Keep only
  matching copies with the same action, scope and link status. Count
  selections hidden by filters and pagination.
  Keep range selection within a group and page. Never bulk-select a linked
  overwrite that requires individual approval. Gate terminal answers on the
  visible review and require a fresh gesture for consecutive approvals.
  Share only in-flight directory checks. The source and destination of a copy
  may share a single live traversal, never one from before staging or approval.
  A read-only vault walk checks the physical mount around a nested inventory
  and the live checkout at each descent. Keep native and writer checks live.
  A locked sync, profile or linked change may reuse a post-approval index read
  only while the index, `.git` entry and configuration are unchanged. Read Git
  again after pruning. Check paths live for each file and run the complete
  profile or link check before publishing. Preserve the order of reviewed
  changes and recheck live boundaries before each write; uncommitted encrypted
  library writes inside a single SQLite transaction may stage concurrently while
  sharing only in-flight directory checks and rolling back atomically on failure. Discard stale scan
  results and search keys when the workspace or profile changes. A reused
  profile name must not restore another profile’s search or draft.
- Lock on suspend and check again on resume. Revoke the key, secret prompts,
  previews and active reviews. Never resume writes automatically. Validate
  displayed checkout paths in the main process before revealing or copying
  them. Keep focus refresh local and idle. Record only the time of a successful
  desktop backup under its workspace identity.
- Keep desktop preferences separate from workspace data. Reset must preserve
  projects, profiles and payload. Scope overrides to the workspace and project.
  Remember the last project or library position through settings and activity.
  Clear it when resume is disabled. Defer an encrypted startup view until
  successful unlock of the same member. Reopen only an existing view within the
  available displays. Preserve layout without saving search results. Store
  unfinished form text only with secure OS encryption and in the matching
  workspace, project and applicable profile IDs. Keep invalid repository
  addresses in memory only.
  Clear private searches in both navigation directions on profile changes.
  Offer inline form edits only before the first approval or secret prompt.
  Shortcuts, retries and crash recovery must never replay approvals, resume a
  mutation or bypass a fresh review. Keep desktop data on uninstall by default.
  Confirm deletion separately and remove only the verified desktop state file.
- Keep diagnostic events local and allowlisted. Exclude paths, URLs, file contents,
  input and raw errors. Require opt-in for any telemetry or crash reporting and
  stop sending when permission is withdrawn.
- Default to Stable. Ask once at launch before automatic checks and remember
  either answer. Keep manual checks available, alerts independent and automatic
  downloads separately opt-in. Stop withdrawn background work promptly.
  Notices must preserve focus and typing. Keep the running build and its release
  notes distinct from an offer. **Update** must replace the running app in
  place, including on channel switches. Keep shortcuts and the normal launch
  path working. Reserve installer links for first installs and manual recovery
  on the release page. Never hand an update to the browser or ask for another
  installation folder. Resolve and verify assets in the main process. Use the
  owning package manager for system packages. Require explicit restart approval,
  preserve unfinished work and keep a recovery copy until startup succeeds.
  Recheck the app, staged files and workspace before replacing anything. Restore
  the previous app if startup fails. Block releases that erase
  desktop state or cannot read the workspace. Check compatibility before
  delivery and revalidate postponed installs before launch. Require explicit
  workspace list support in release metadata and the installed app. Require
  `repo-lib-vaults-1` support in both for encrypted configurations and
  `repo-lib-projects-3` if any workspace has archived projects. A saved
  path alone never authorizes launching another program.
- Keep Git execution shell-free and file replacement in the shared safety
  helpers. Preserve portable path handling and Windows behavior. Keep workflow
  decisions in [src/core/workflows.ts](src/core/workflows.ts), behind `WorkflowUi`,
  and terminal rendering in [src/ui/workflow-app.tsx](src/ui/workflow-app.tsx).

## Change discipline

- For every change, establish the requested outcome and relevant root cause.
  Trace execution/data paths, callers, dependencies, shared contracts and
  invariants, including affected tests, schemas, configuration, build/CI/release
  workflows, docs, and AI instructions or skills. Read implementations,
  consumers, and tests beyond the immediate diff; check conflicting assumptions,
  regressions, duplication, unnecessary complexity, and resource inefficiencies.
  Verify suspected problems with tests or targeted measurements.
- Make the smallest complete fix, including necessary supporting updates.
  Resolve issues introduced by the change; report unrelated findings separately.
  Broad refactors, redesigns, dependency migrations, and opportunistic cleanup
  require an explicit request. Review the final diff against the impact analysis;
  before committing, inspect the staged diff and exclude unrelated edits.
- Check README/docs, comments, examples, contributor guidance, root/nested AI
  instructions, and project skills with their scripts/references on every change.
  Update affected guidance in the same change when behavior, interfaces, setup,
  commands, architecture, or workflows change. Fix stale links and conflicting
  instructions at their authoritative source; leave unaffected artifacts alone.
  Implementation and guidance must agree before completion.

## Validation

Use Node.js >=22.13 and the pnpm version pinned in [package.json](package.json);
preserve `pnpm-lock.yaml`. Follow [README development steps](README.md#development).

Write extensive automated coverage for changed behavior: normal paths,
boundaries, failures, and affected integrations. Bug fixes need regression tests
that catch the original defect when feasible. Assert behavior, not implementation
details. Use [tests/helpers.ts](tests/helpers.ts) for isolated real Git repositories,
local bare remotes, and temporary configuration; never test against personal
libraries. Exercise relevant traversal, tracked/ignored, nested-project,
overwrite, cancellation, and partial-failure cases.

When changing vault behavior, check the protocol against the implementation
and run `bash verification/check.sh` with Node and Z3. Cover concurrent
clients, interrupted publication and uncommitted reads with isolated databases.

Before committing, run new and relevant existing tests and all required checks
from the repository root: `pnpm run typecheck`, `pnpm test`, `pnpm run coverage`,
`pnpm run build`, and `pnpm run pack:verify`. Use `pnpm run check` to run these
checks with `pnpm run format:check`, `pnpm run lint`, and `pnpm run desktop:build`.
Use `pnpm run format` to apply the Oxfmt configuration and review the resulting
diff. For dependency changes, also run `pnpm audit --audit-level high`.
Preserve the coverage thresholds in
[vitest.config.ts](vitest.config.ts) and the Windows/Ubuntu, Node 22/24 matrix in
[CI](.github/workflows/ci.yml). All required checks must pass; report failures or
blockers and do not commit or claim success when they cannot run. Never weaken
valid assertions, skip failures, or bypass checks. Documentation-only authoring
needs link/content/diff review, not new application tests; commit gates still apply.

Stable releases and npm publication are manual. Keep the npm package restricted to compiled output, README,
license, and package metadata. Preserve [package verification](scripts/verify-pack.mjs).
Keep desktop files on the [staging allowlist](scripts/stage-desktop.mjs) and
verify packaged resources with [the desktop verifier](scripts/verify-desktop.mjs).
For packaging changes, run `pnpm run desktop:package` and
`pnpm run desktop:test:packaged` with a real or virtual display. Exercise both
channels and the [offline installation check](scripts/verify-update.mjs) when
update delivery changes. Keep the Windows, macOS and Linux x64/arm64 packaging jobs.
Verify native installers and updater archives. Test the original executable
path, rollback, changed files and postponed restart in a disposable profile.
Keep both channels' installer links and expected files in
[the release asset list](scripts/release-assets.mjs). Windows and macOS installers
are unsigned. Mac apps use ad hoc signing without notarization. The manual
[draft workflow](.github/workflows/release.yml) promotes checked stable artifacts
for the same `main` commit. Review assets before publishing a stable version.
The [nightly workflow](.github/workflows/nightly.yml) checks every 30 minutes
and automatically publishes verified GitHub prereleases for changed `main`
commits at most once per six hours. Only an explicit forced manual run may
skip that interval. Honor the pause switch, reject already published commits
and repeat eligibility checks before publishing. Keep checks and packaging read-only.
Require a current commit, the complete matrix and verified uploads before
publishing a nightly. Preserve the stable Latest link and keep
[the release notes](docs/nightly.md) current. Keep local audits, private payload
and generated installers and archives out of the index.

## PR communication

- Use a short Conventional Commit title describing the outcome. Start the body
  with the problem, then the fix and resulting behavior; include only material
  implementation details, risks, and actual validation. Keep one concern per PR
  and rewrite stale descriptions when scope changes.
- End agent-written PR bodies with the actual model and harness. Begin posted
  comments/review replies with brief model/harness attribution and whose behalf
  you represent. Use known identities; if unavailable, identify the agent
  honestly and say "the user". Never guess versions or post placeholders.
- Verify review feedback against current source and diff. Explain the specific
  fix with evidence, or justify declining it; distinguish false positives from
  valid improvements outside scope. Resolve threads only after addressing the
  concern or recording a justified dismissal. Avoid repetitive status comments
  and claims about tests not run.
- For visible terminal UI changes, include before/after images and short video
  when timing matters, using the supported PR upload mechanism. Keep PR-only
  media out of source control and disclose unavailable evidence.
- These rules do not authorize opening PRs or posting messages; apply them only
  within explicit user authorization, including existing PR-review authorization.

<!-- context7 -->
Use Context7 MCP to fetch current documentation whenever the user asks about a library, framework, SDK, API, CLI tool, or cloud service — even well-known ones like React, Next.js, Prisma, Express, Tailwind, Django, or Spring Boot. This includes API syntax, configuration, version migration, library-specific debugging, setup instructions, and CLI tool usage. Use even when you think you know the answer — your training data may not reflect recent changes. Prefer this over web search for library docs.

Do not use for: refactoring, writing scripts from scratch, debugging business logic, code review, or general programming concepts.

## Steps

1. Always start with `resolve-library-id` using the library name and what to look up in the library's documentation, unless the user provides an exact library ID in `/org/project` format
2. Pick the best match (ID format: `/org/project`) by: exact name match, description relevance, code snippet count, source reputation (High/Medium preferred), and benchmark score (higher is better). If results don't look right, try alternate names or queries (e.g., "next.js" not "nextjs", or rephrase the question). Use version-specific IDs when the user mentions a version
3. `query-docs` with the selected library ID and what to look up in the library's documentation (not single words), scoped to a single concept. If the question spans multiple distinct concepts (e.g. routing and auth and caching), make a separate `query-docs` call per concept with the same library ID, unless the question is about how the concepts interact — combined queries dilute ranking and return shallow results for each topic
4. Answer using the fetched docs
<!-- context7 -->
