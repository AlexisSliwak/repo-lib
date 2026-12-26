## In this nightly

- Choose **Switch workspace** or run `repo-lib workspace` to manage independent worktrees and libraries. Switching changes the active pair for the desktop and CLI without moving files.
- Run `repo-lib status` to check saved files without fetching or writing. Add `--full` for large files and `--json` for scripts. Use `repo-lib help <command>` for examples and `repo-lib whats-new` for offline highlights.
- **Check remaining** finishes an interrupted project check. **Retry unavailable** rechecks only the projects that could not be read. Sort files by status or saved size, and use **Back** to return to a search.
- Press **Ctrl/Cmd+K** to find a workspace, project, checked file, command or setting. Try a project name and filename together. **Next project to review** checks the next project that needs attention.
- **Compare** and **View saved** let you inspect private files before a fresh review. Use **F7** and **Shift+F7** to move between changes. Select a group across pages or choose **Deselect others** to keep only checked matches.
- **Session activity** lets you filter results, reopen a project and clear the window’s history. Search settings, reset a single shortcut or project, and filter local diagnostics under **Help & logs**.
- **Backups** shows the size and scope of private files before transfer. Export covers the active workspace. Choose **Add workspace** to import a backup alongside it, keeping the original library and checkout in place.
- **Manage** lets you search long profile lists. Switching profiles reviews private file changes together and stops if switching would discard unsaved edits.
- **Restore** asks before an incoming fast-forward. If the check fails, open **Repository settings** from the result. Choose **Use as source** beside the intended fetch URL, then confirm. Changing a branch upstream requires separate approval.
- **Discover new** suggests only new, untracked, non-ignored files. CLI `push` and `pull` ask before removing saved copies now tracked by Git. On a case-insensitive checkout, a different spelling cannot turn a tracked file into private payload. Both clients reject new restore addresses with hidden parameters or credentials.
- The app remembers the layout and sidebar. Recover an interrupted form or edit a rejected entry without replaying approvals. **Help & logs** offers separate confirmation before removing desktop data.
- **Workspace details → Updates** shows release notes and the installer for your system. Allow or decline automatic checks at launch. Background downloads need separate permission. Install a portable copy in a new folder, then choose **Update and Restart** or **Later**.

**Before adding or renaming your first workspace**, check that your other clients support workspace lists. Repo Lib asks before converting the configuration. Older clients cannot open the list.

**Before creating your first profile**, export a backup and keep it private. Profiles upgrade the active workspace to version 2. Repo Lib 0.2.0 and older clients cannot open it. To try this build separately, use a different `REPO_LIB_CONFIG`, worktree and library.

macOS 13 or later is required. Only run builds from a source you trust.
