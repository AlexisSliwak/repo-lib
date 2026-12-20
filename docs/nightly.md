## In this nightly

- **Desktop installers** add Repo Lib to Start, Applications or the Linux applications menu. Quit the app and run a newer installer to update that copy.
- **Check projects** finds differences locally. Pin projects, filter by **Needs review** or use **Ctrl/Cmd+K** to search projects, checked filenames and actions.
- **Stored files** shows the active profile, scope and local status of each file. Choose **Compare** or **View saved** to inspect a file privately, then start a fresh review for it. The review counts checked files hidden by a filter or on other pages.
- Choose **Dark**, **Light** or **System** under **Workspace details → Preferences**. The sidebar keeps common actions accessible in small windows.
- **Workspace details → Updates** lets you choose Stable or Nightly and check GitHub. An approved update installs in a new portable folder. Open the new copy and repin your shortcuts. Automatic checks are off by default.
- **Backups** exports a private, plaintext copy of registered projects and every profile. Import verifies it against your Git checkouts and activates a new library. Your old library and checkout stay in place.
- Customize shortcuts and set review defaults per project. Reopen your last view, retry failed remote checks and inspect redacted local diagnostics under **Help & logs**.
- CLI `push` and `pull` now ask before permanently removing any library copy tracked by Git. Declining the combined review keeps private files intact.
- **Project profiles** give files such as `.env` a separate version for each environment. Keep the rest shared. Review worktree changes together before switching. Repo Lib stops if switching would discard unsaved edits.
- **Restore** checks the live upstream. It asks to fast-forward only when there are incoming commits it can apply safely.
- **Discover new** lists only new, untracked, non-ignored files. Use **Refresh stored** to review existing copies or remove copies now tracked by Git.

**Before creating your first profile**, export a workspace backup and keep the entire folder private. Creating a profile upgrades the configuration to version 2 for the whole workspace. Repo Lib 0.2.0 and older clients cannot open it. You can try this build with a separate `REPO_LIB_CONFIG`, worktree and library.

macOS 13 or later is required. Only run builds from a source you trust.
