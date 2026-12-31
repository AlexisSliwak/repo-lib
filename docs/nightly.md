## In this nightly

- **Workspace details → Updates** now updates the app in place. Choose **Update**, then **Update and Restart** or **Later**. Keep using the same shortcuts. Checks and background downloads still need separate permission. If your current version only offers an installer or another folder, install this build once to get the new updater.
- **Restore files only** or `repo-lib restore --path .env` reviews saved files offline, even with uncommitted work. Git and tracked copies stay unchanged. **Restore** and `pull` keep their normal Git checks.
- Expand a file to **Restore file** or **Remove saved copy…**. The latter keeps your checkout file. Check the shared or profile scope carefully. There is no undo.
- Recover a missing checkout with **Re-clone project…** or reconnect a project you moved. Archive unused projects to leave them out of sync and future backups. **Archiving or reconnecting requires version 3 support on every client.** The original copies stay saved.
- The desktop locks encrypted libraries on sleep. Unlock again on wake. Select several folders with **Add project**, right-click to show a checkout path or copy it, and zoom from **View**. Idle projects recheck locally when you return. **Backups** shows the last verified desktop backup for this workspace.
- Run `repo-lib status --all-projects --summary --check` from any directory. Use `repo-lib diff .env` in a private terminal to review a single file. Approved text may remain in scrollback.

- Discover new files faster in large Git repositories. Profile lists skip file scans, workspace checks share available comparison slots, and `vault info` finds shared files across projects in one pass.
- Run `repo-lib status --path config --summary --check` for counts without filenames. Repeat `--path` to combine files and folders in `status` or `list`. With `--check`, differences and incomplete comparisons return exit code 3. You can still narrow the report with `--linked` or `--changed`.
- Type words in any order to filter terminal choices. Use Ctrl+Left or Ctrl+Right to edit a path by component and Ctrl+W to remove the previous word. For back-to-back confirmations, press Space then Y to approve the next review.
- Sort projects by **Most to review** or **Most files**. Filter and choose **Check matches** across pages. Jump to a page by number, browse folders with the keyboard and use **Back** and **Forward** to return to a search.
- Search the displayed comparison with **Ctrl/Cmd+F**. In a Refresh or Restore review, **Limit to matches** unchecks changes outside your filtered file list, including tracked cleanup. Use **Show selected** before applying.
- In a review, use **F8** and **Shift+F8** to move between matching previews. Shift-click or Shift+Space extends a selection within one group and page. Group and range selection leave linked overwrites with a warning for individual review.
- **Resume the last view** can return to an encrypted project after you unlock it at startup. Private previews and searches stay closed.
- Use **Edit entries** before approving a form to correct text and review the new choices. Find workspaces by folder or storage type, search for customized projects in Preferences and use **Find by key** to identify a shortcut.
- Filter **Session activity** by operation or file result. Press Enter to reveal a matching path. Search the local diagnostic log and read matching release notes in context.
- **Repository settings** distinguishes the branch remote from the approved restore source. Filter fetch URLs or choose **Check and restore…** to start a fresh review. Opening settings stays offline.
- Run `repo-lib vault verify` or choose **Verify saved files** in **Encryption** or **Backups**. Filter **Included files** by project and scope before confirming a backup. The transfer still includes the entire reviewed inventory.

- Choose **Encryption** or run `repo-lib vault --help` to create or link an encrypted library. **Encrypt library…** verifies a new copy of an existing plaintext workspace. Protect the original, which stays unencrypted.
- **Share with worktrees** offers one saved base file. Use **Join shared file…** in each project that needs it. **Detach** keeps an independent copy. Linking a worktree alone shares no files. Anyone with the library passphrase can decrypt the entire library.
- Use **Sync linked files** or `repo-lib vault sync` to review changes in both directions. Git and other checkouts stay unchanged. If both copies changed, compare them and review one file at a time.
- A concurrent library change invalidates pending approvals. Reload and review again. Use one local disk with reliable locking and keep the live library off network and cloud sync folders.
- **Backups** saves one encrypted workspace at a time, including all its profiles. Recovery makes a new private copy. Keep your passphrase safe. A protected file containing it can unlock scripts through `REPO_LIB_KEY_FILE`. There is no password reset.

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

**Before enabling encryption**, use a build with vault support on every client. Encrypted workspace lists require a newer format even for one worktree. The CLI needs Node.js 22.13 or newer with SQLite support.

**Before adding or renaming your first workspace**, check that your other clients support workspace lists. Repo Lib asks before converting the configuration. Older clients cannot open the list.

**Before creating your first profile**, export a backup and keep it private. Profiles upgrade the active workspace to version 2. Repo Lib 0.2.0 and older clients cannot open it. To try this build separately, use a different `REPO_LIB_CONFIG`, worktree and library.

macOS 13 or later is required. Only run builds from a source you trust.
