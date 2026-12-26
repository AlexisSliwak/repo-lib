## In this nightly

- **Desktop installers** add Repo Lib to Start, Applications or the Linux applications menu. Quit the app and run a newer installer to update that copy.
- Browse the **Project library** as a grid or list. **Check projects** finds differences locally. Open a project's review count to recheck it and focus on files that need attention. **Ctrl/Cmd+K** searches projects, checked filenames and actions.
- **Stored files** shows the active profile, the scope and status of each file, and which way each sync copies files. **Compare** and **View saved** let you inspect a file before starting a fresh review. The review summarizes selected changes by action, including selections hidden by filters or pagination. A preview closes when its file leaves the list.
- Choose **Dark**, **Light** or **System** under **Workspace details → Preferences**. The sidebar keeps common actions accessible in small windows.
- **Workspace details → Updates** shows release notes and the installer for your system. Allow or decline automatic checks at launch. Portable background downloads need separate permission. Install in a new folder, then choose **Update and Restart** or **Later**.
- The updater blocks older builds that cannot read your profiles or would erase unfinished forms and desktop preferences.
- Repo Lib remembers the grid or list layout and sidebar visibility. Recover an interrupted form or edit a rejected entry without replaying approvals. **Help & logs** offers confirmed removal of local desktop data.
- The CLI and desktop app reject new restore addresses with embedded credentials or hidden parameters. Git errors include a recovery step and omit raw remote output.
- Run `repo-lib whats-new` for offline release highlights in the terminal.
- **Backups** exports a private, plaintext copy of registered projects and every profile. Import verifies it against your Git checkouts and activates a new library. Your old library and checkout stay in place.
- Customize shortcuts and set review defaults per project. Reopen your last view, retry failed remote checks and inspect redacted local diagnostics under **Help & logs**.
- CLI `push` and `pull` now ask before permanently removing any library copy tracked by Git. Declining the combined review keeps private files intact.
- **Project profiles** give files such as `.env` a separate version for each environment. Keep the rest shared. Review worktree changes together before switching. Repo Lib stops if switching would discard unsaved edits.
- **Restore** checks the live upstream. It asks to fast-forward only when there are incoming commits it can apply safely.
- **Discover new** lists only new, untracked, non-ignored files. Use **Refresh stored** to review existing copies or remove copies now tracked by Git.

**Before creating your first profile**, export a workspace backup and keep the entire folder private. Creating a profile upgrades the configuration to version 2 for the whole workspace. Repo Lib 0.2.0 and older clients cannot open it. You can try this build with a separate `REPO_LIB_CONFIG`, worktree and library.

macOS 13 or later is required. Only run builds from a source you trust.
