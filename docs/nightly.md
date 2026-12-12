## In this nightly

- **Project profiles** give files such as `.env` a separate version for each environment. Keep the rest shared. Review worktree changes together before switching. Repo Lib stops if switching would discard unsaved edits.
- **Restore** checks the live upstream. It asks to fast-forward only when there are incoming commits it can apply safely.
- **Discover new** lists only new, untracked, non-ignored files. Use **Refresh stored** to review existing copies or remove copies now tracked by Git.

**Before creating your first profile**, back up the workspace configuration and plaintext library together. Creating a profile upgrades the configuration to version 2 for the whole workspace. Repo Lib 0.2.0 and older clients cannot open it. You can try this build with a separate `REPO_LIB_CONFIG`, worktree and library.

Windows builds are unsigned. macOS 13 or later is required. The Mac apps are ad hoc signed and have no notarization. Only run builds from a source you trust.
