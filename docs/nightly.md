## In this nightly

- Run `repo-lib vault verify` or choose **Encryption → Verify saved files** to check an encrypted workspace, including inactive profiles. In a backup review, expand **Included files** to see names, scopes and sizes before confirming.
- Focus `repo-lib status` with `--linked` or `--changed`. Add `--check` to return exit code 3 for differences or incomplete comparisons. Type to filter terminal choices, including `repo-lib vault join --pick`. For back-to-back confirmations, press Space then Y to approve the next review.
- Filter projects and choose **Check matches** to check that group across pages. Browse folders, search just filenames and use **Needs review** in the quick switcher.
- In a review, use **F8** and **Shift+F8** to move between matching previews. Shift-click or Shift+Space extends a selection within one group and page. Group and range selection leave linked overwrites with a warning for individual review.
- **Resume the last view** can return to an encrypted project after you unlock it at startup. Private previews and searches stay closed.
- Find a result in **Session activity** by project, warning or file outcome. Use **Changed** to find customized settings and search the running and offered release notes separately.
- **Repository settings** shows commits ahead or behind the locally known upstream without fetching. Filter long remote lists by name or URL.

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
- **Workspace details → Updates** shows release notes and the installer for your system. Allow or decline automatic checks at launch. Background downloads need separate permission. Install a portable copy in a new folder, then choose **Update and Restart** or **Later**.

**Before enabling encryption**, use a build with vault support on every client. Encrypted workspace lists require a newer format even for one worktree. The CLI needs Node.js 22.13 or newer with SQLite support.

**Before adding or renaming your first workspace**, check that your other clients support workspace lists. Repo Lib asks before converting the configuration. Older clients cannot open the list.

**Before creating your first profile**, export a backup and keep it private. Profiles upgrade the active workspace to version 2. Repo Lib 0.2.0 and older clients cannot open it. To try this build separately, use a different `REPO_LIB_CONFIG`, worktree and library.

macOS 13 or later is required. Only run builds from a source you trust.
