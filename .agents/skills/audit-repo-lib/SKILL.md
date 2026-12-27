---
name: audit-repo-lib
description: "Audit repo-lib's encrypted and plaintext file safety, Git synchronization, configuration, terminal workflows, and packaging; verify findings and plan or perform authorized audit follow-ups. Use for project or scoped audits, not audit-skill creation or routine feature work."
---

# Audit repo-lib

Produce evidence-backed findings and independently actionable fix groups for this local untracked-file library. Read [project-context.md](references/project-context.md) before investigating; it maps contracts to implementations, tests, configuration, and terminal evidence. Read [reporting.md](references/reporting.md) before writing reports.

## Contract and scope

Resolve the repository containing this skill and read applicable AGENTS.md files and README.md. Refresh the anchors and commands below against current source; requirements come from the project instructions and documented product intent, not merely today's implementation.

Prioritize preventing data loss and secret exposure. Encrypted and legacy plaintext libraries preserve only untracked machine-local payload. Keep indexed files and remote metadata out of it. The Git index defines tracked status. Keep canonical roots disjoint except for an identical encrypted vault with distinct worktree members. Traversal and mutations must stay within the intended project and exclude links, junctions, Git administration and nested projects. Keep `init` registration separate from payload import, explicit `add` separate from non-ignored bulk discovery, and missing worktree files separate from library deletion. Remote `pull` must fast-forward before overlay and refresh tracked paths before pruning/copying. Distinguish a vault commit from completed Git, native file and configuration changes. Trace both the publishing and receiving worktrees for file links. Exercise cancellation, stale approvals, protected key handling and recovery with synthetic data. See the [vault walkthrough](references/project-context.md#encrypted-libraries).

Honor the requested area/baseline. A scoped audit follows its consequential dependencies without expanding to unrelated areas. Audit-only writes are reports and their local ignore setup; application fixes, dependency changes, commits, and external posts require authorization in the user's request. Preserve existing edits and prior reports. Never inspect or exercise the user's real library, load personal configuration to run the CLI, or include real payload/credentials in reports. Use isolated fixtures from tests/helpers.ts.

## Prepare a run

Record the revision, dirty state, included/excluded paths, and requested outcome. Exclude generated/vendor files and old audit output from source searches. Revalidate older findings rather than importing them as facts.

Set up reports only during an actual audit, from the resolved repository root:

1. Inspect `.project-audit` and its existing ancestors for symlinks/junctions; refuse redirected storage. Use `git ls-files -- .project-audit` to detect tracked reports. If any exist, stop report setup and report the storage conflict; never overwrite or untrack them automatically.
2. Check `git check-ignore -v -- .project-audit/run.md`. The repository's `.gitignore` normally covers this path. If it is not ignored, resolve the local exclude file using `git rev-parse --git-path info/exclude` (do not assume `.git` is a directory). Preserve its contents and append the anchored pattern `/.project-audit/` only if needed. This local report-storage change is allowed. Do not ignore `.agents/skills`.
3. Create `.project-audit/<UTC-timestamp>-<UUID>/` inside the canonical project with an exclusive directory creation. Use the installed runtime's filesystem API, such as Node's `mkdir` with `recursive: false`, and exclusive new report writes. On a name collision select a fresh UUID. Never reuse an older run. Create `agents`, `issues`, and `groups` beneath it as needed.
4. After creating `run.md`, verify that exact file with `git check-ignore -v -- <relative-file>` and `git ls-files -- <relative-file>`: ignore must match and tracked output must be empty. Repeat for every actual report at completion. If verification fails, stop report writes and disclose the gap. Do not claim ignored storage without checking actual files.

Use the reporting contract's layout. Populate run.md with each selected area, owner, status (planned/covered/out of scope/uncovered), report link, and gaps. Sequential investigation is sufficient; record whether independent review occurred rather than assuming it did.

## Investigate and verify

Follow the selected rows in the project context. Keep the remote-pull sequence and its filesystem consumers together. For every important path, account for entry, async calls, state changes, success/failure evidence, cancellation, and partial completion. Trace the actual helper implementation and callers, not just names or a nearby test. Mark unresolved boundaries with the next evidence needed.

Resolve effective configuration from input through its consumer; compare test overrides with production defaults. Follow errors through Git buffers, workflow promises, terminal messages, and process exit. Inspect README/help, comments, scoped instructions, and this skill's references against behavior and intended policy. Record both sides of disagreements, distinguishing stale guidance from code violating policy.

Confirm candidates with a focused isolated reproduction or a complete corroborated static trace. Record commands, working directory, exit/result, runtime assumptions, and unavailable checks in validation.md. Version-dependent library/tool questions require the project's Context7 workflow: resolve the library first, then query the relevant concept using the actual version. If unavailable, use primary documentation and label remaining uncertainty; never send private code or data to documentation searches.

A finding needs a trigger, violated contract, consequence, source evidence, and an observable acceptance check. Challenge contrary evidence; classify candidates as accepted, duplicate, rejected, or needs evidence. Style preferences, hypothetical catastrophes, missing tools, and coverage percentages alone are not defects. A clean audit has zero accepted issues.

## Reconcile and finish

Apply the reporting reference's priority/difficulty/complexity scales with separate evidence and estimate confidence. Deduplicate by root cause and remedy. Assign each accepted issue one owning group with affected implementation, tests, configuration, and guidance paths; explain shared work once, acceptance criteria, dependencies, and file ownership conflicts. Preserve all auditor summaries, including negative results and substantive follow-ups.

Write summary.md with verified counts, ordered groups, first ready action (or none), coverage, command results, hypotheses, and limitations. Check IDs, reciprocal group membership, acyclic dependencies, estimates, counts, and links. Verify ignored/untracked storage for every report and compare the final worktree to the initial dirty state.

Complete means the agreed scope's execution, terminal evidence, configuration, and guidance paths were examined and reports reconciled. Unexamined behavior makes the audit partial; confirmed open defects do not prevent audit completion. Link the saved summary and disclose material gaps.

If fixes are also requested, revalidate current findings, follow group dependencies, and make the smallest complete correction including affected guidance. Use regression tests for normal, boundary, failure, and integration behavior. Follow AGENTS.md's full checks before any commit; never weaken thresholds or mark a fix resolved when required checks fail. Preserve the original audit and record dated follow-up evidence separately.
