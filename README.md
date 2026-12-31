<img align="right" width="210" alt="" src="https://raw.githubusercontent.com/AlexisSliwak/repo-lib/main/desktop/assets/archive.png">

# Repo Lib

Keep local files such as `.env` alongside your Git projects, even after a fresh
clone. Repo Lib stores the untracked files you select in a separate **library**
and restores them to the matching project in your **worktree**.

[Stable](https://github.com/AlexisSliwak/repo-lib/releases/latest) · [Nightlies](https://github.com/AlexisSliwak/repo-lib/releases) · [Desktop](#desktop-app) · [Encryption](#encrypted-libraries) · [Workspaces](#workspaces) · [Profiles](#environment-profiles) · [Backups](#private-workspace-backups) · [CLI quick start](#quick-start) · [Development](#development) · [Builds](#continuous-integration-and-builds)

> [!WARNING]
> New setups offer [encrypted libraries](#encrypted-libraries) by default.
> **Existing plaintext libraries stay unencrypted** until you explicitly create
> an encrypted copy. Keep every library and backup private, outside Git.
> Never publish or commit them.

Repo Lib has an Electron desktop app and an interactive CLI. Both use the same
configuration, project registry and sync workflows. Git must be available on
the system PATH. The packaged desktop app includes its runtime. The CLI requires
Node.js **22.13 or newer** with SQLite support.

## Desktop app

Open the [latest stable release](https://github.com/AlexisSliwak/repo-lib/releases/latest)
or choose a **Nightly** prerelease from [all releases](https://github.com/AlexisSliwak/repo-lib/releases).
Named workspaces, file checks, the quick switcher, profiles and change-aware
Restore require a recent nightly or a build from current source. The **Nightly**
badge identifies prereleases.
**Workspace details → Updates** shows the running version, channel and
**What’s New**. Use [Update](#updating-the-app) for an existing installation.
If your build only offers an installer or a separate folder, install a newer
build once to get in-place updates.

Choose your installer in the release's **Desktop installers** table. Use
`x64` for Intel or AMD processors and `arm64` for Apple silicon or other
64-bit Arm processors. Older releases may only have portable archives.

| System | Filename ending | Install and open |
| --- | --- | --- |
| Windows | `windows-x64.exe` or `windows-arm64.exe` | Run Setup for your account, then open **Repo Lib** from Start. |
| macOS | `macos-arm64.pkg` or `macos-x64.pkg` | Open the package, follow Installer and launch **Repo Lib** from Applications. |
| Debian / Ubuntu | `linux-x64.deb` or `linux-arm64.deb` | Open the package in your software installer, then launch **Repo Lib** from the applications menu. |
| Fedora | `linux-x64.rpm` or `linux-arm64.rpm` | Open the package in Software, then launch **Repo Lib** from the applications menu. |

Before running the installer, compare its SHA-256 digest with its line in the
release's `SHA256SUMS`. Use `sha256sum` on Linux or in Git Bash, or `shasum -a 256`
on macOS, followed by the downloaded filename. The ZIP and tar.gz files under
**Assets** support portable installations and in-app updates. The `cli.tgz`
asset is for the command line. GitHub's source archives require a build.

For a portable copy or an older release, extract the matching ZIP or tar.gz
and keep the folder together. Open `Repo Lib.exe` on Windows, `Repo Lib.app`
on macOS or `./"Repo Lib"` inside the extracted Linux folder.

The Windows and macOS installers are unsigned. The Mac app requires macOS 13
or later, has an ad hoc signature and lacks Apple notarization. Your system
may warn or block installation or launch. You can also
[build from source](#development). See [Linux sandbox guidance](#continuous-integration-and-builds)
if the app reports a sandbox error.

An existing CLI workspace appears on startup. On first use, choose **Set up
library** to create a library, **Link encrypted library…** to connect another
worktree, or choose the recovery action for your backup format. Check both
paths before confirming. See [Encrypted libraries](#encrypted-libraries).

### Workspaces

A **workspace** pairs one worktree with its own library view. For example,
**Personal** and **Work** can each have a project called `website` with its own
files, restore address and profiles. The desktop and [CLI](#repo-lib-workspace)
share one active workspace per configuration file.

1. Choose **Switch workspace** in the sidebar or **Workspace details →
   Preferences → Manage workspaces**. Your existing pair appears as **Default**.
2. Choose **Add workspace** and give it a unique name. Create or link an
   [encrypted library](#encrypted-libraries), discover projects in plaintext
   mode or restore a [backup](#private-workspace-backups). Keep worktrees and
   libraries disjoint. Only an exact encrypted library root can be reused.
3. Review the folders and confirm. The new workspace becomes active. To return,
   choose **Switch** beside the previous pair or find it with `Ctrl/Cmd+K`.
   Switching leaves Git and private files untouched. If you switched in another
   window or the CLI, choose **Reload workspace** in the desktop app.

**Rename** changes the label. **Archive** hides an inactive workspace from quick
switching and keeps its name, folders and settings reserved. Open **Archived
workspaces** and choose **Unarchive** to make it available again. With multiple
workspaces, search by name, folder, status or storage type. **Same library**
shows other worktrees linked to this encrypted library. **Archived** finds
pairs you can bring back. Use arrows, Home, End and Page Up or Page Down in
workspace and profile lists. Esc returns to search or clears its filters.

> [!IMPORTANT]
> Opening an existing configuration keeps its format. The first time you add
> or rename a workspace, Repo Lib asks before saving a workspace list. Older
> clients cannot open that list. Each workspace keeps its own configuration
> version and [profiles](#environment-profiles).

### Find a project or file

**Project library** lists active Git checkouts. Use **Add project** to select
one or more existing checkouts. Repo Lib registers them in order. Canceling
or encountering an error stops the remaining registrations and keeps those
already completed. **Clone repository** shows the source and destination
for approval, clones tracked source into a new worktree folder, and registers
its origin. Each project has its own library folder. Cloning leaves submodules
uninitialized.

- Right-click a project or file to **Show in folder**, **Copy checkout path**
  or **Copy relative path**. These refer to the checkout. A missing file has
  no folder selection to show. Use **Project location…** or **Location…**
  to open the same menu with the keyboard. Paths copied to the clipboard
  may appear in clipboard history.
- Use the **View** menu to zoom in, zoom out or reset the zoom.
- When you return to an idle project after working elsewhere, Repo Lib checks
  saved files again locally. Open reviews, selections and text entry keep
  their place. This check never contacts a remote or syncs files.
- Switch between **Grid view** and **List view** next to the sort button.
  Star a project to pin it in the sidebar and at the top of either view.
  Select **Pinned** to hide everything else. Use **Toggle sidebar** in the
  top bar to make more room. Repo Lib remembers the grid or list layout and
  sidebar visibility across restarts.
- **Check projects** compares saved files with each local checkout. It leaves
  files untouched and never fetches from a remote. Select **Needs review** to
  see projects with differences, incomplete checks or unavailable checkouts.
  **In sync** includes only projects with at least one saved file and no
  differences or incomplete comparisons. Stopping keeps finished results.
  Choose **Check remaining** to finish a partial check or **Retry unavailable**
  after reconnecting a drive. Both work across the library, including projects
  hidden by the current filter. To check a subset, filter by name, **Pinned**
  or **Needs review** and choose **Check matches**. This checks the matching
  projects on every page and keeps other results in place.
- Sort by **Most to review** or **Most files** to prioritize checked projects.
  **Unavailable** isolates checkouts to reconnect. **No stored files** finds
  projects where you can start adding files.
- Select a project's **to review** count to check it again and show the files
  that still need attention. If everything now matches, you see all files.
  Opening the project by name shows all files unless you entered a file search.
- Search for a project and a checked filename together, such as `website .env`.
  Words can appear in any order. You can paste paths with either slash style.
  Narrow the search to **Projects** or **Files** once you have checked projects.
  Press `/` or `Ctrl/Cmd+F` to focus search. Press Enter to open the first
  match on this page or Down to move into the list. Use arrows to move
  through a grid, Page Up and Page Down for longer lists and Esc to return
  to search. On lists with three or more pages, enter a page number and
  press Enter or choose **Go**.
- **Quick switcher** (`Ctrl/Cmd+K`) finds projects, checked files, other
  workspaces, commands and settings. Choose **Files** to browse checked paths
  or **Settings** to jump to a control. **Workspaces** also searches folder
  paths. Exact names and paths come first, including spaces inside a name.
  Press Ctrl+Up or Ctrl+Down to jump between result groups. Ctrl+Page Up
  and Ctrl+Page Down change categories. **Needs
  review** lets you pick a project to recheck. **Next project to review**
  moves to another project with outstanding changes.
- **Back** and **Forward** (`Alt+Left` and `Alt+Right`, or `Cmd+[` and
  `Cmd+]` on macOS) return to a project, library search, repository,
  settings section or activity list. Reopening a project checks it again.
  History stays in this window and clears on lock or workspace change.
  Changing profiles clears the project's file and remote searches.
  Library searches use names and paths, never file contents.

### Recover or archive a project

Open a project with a missing checkout to **Re-clone project…** from its
saved restore address or **Reconnect moved project…** to a Git checkout you
already moved. Both leave private files for a separate **Restore files only**
review. See [project commands](#repo-lib-project) for requirements and recovery.

Choose **Archive project…** to keep the saved copies and stop including the
project in checks, sync and new backups. Choose **Archived projects** in
the project library to bring it back. This also works when a missing checkout
would otherwise prevent a backup. Linked copies stay connected while archived.

> [!IMPORTANT]
> Archiving or reconnecting saves version 3 of this workspace. Check every
> desktop and CLI installation for project archive support first. Older builds
> cannot open the configuration until you unarchive the last project.

### Check and sync files

The project view compares each saved file in the active profile with the
worktree. A profile copy takes precedence over Shared. Choose **Needs review**
to hide matching files, or filter by an individual status or scope. Select a
filename for details and profile actions. Search by path, filename or folder,
and choose **Browse folder** to narrow the list while keeping your filters.
Use arrows to browse folders and Backspace to go up a level. Folder counts
and saved sizes follow the search. Sort by path, filename, status or saved
size. Unknown sizes come last. In encrypted libraries, use the file filters
to distinguish **Linked** from **Private** and find **Local edits** or
**Incoming** changes.

**Refresh stored** and **Restore** still check the whole project. To apply
only checked copies that match the filtered file list, choose **Limit to
matches** in the review. This unchecks everything else, including tracked
cleanup. It never checks a file for you. If a file's action, profile or
link status changed, review it separately. **Show selected** lists all the
changes that would apply.

| Status | What to do |
| --- | --- |
| **Different** | Choose **Compare** to see the worktree and library versions side by side or in one diff. |
| **Library only** | Choose **View saved** to inspect a missing file. Restore can bring it back. Refresh keeps it saved. |
| **In sync** | Both copies matched at the last check. |
| **Git tracked** | Git owns this path, even if it is only staged. Refresh or Restore can remove the saved copy after review. |
| **Unavailable** | Check for links, conflicting directories, permissions or recent edits. Reload after resolving the issue. |
| **Not checked** | Automatic content comparisons read up to 32 MiB per side per project. Choose **Check all sizes** to include the remaining files. |

Comparisons show the local version first and the saved version second.
Press `F7` for the next change or `Shift+F7` for the previous one. Switching
between **Unified** and **Split** keeps the current change in view.
Press `Ctrl/Cmd+F` (or your Find shortcut) to search the displayed text.
Enter and Shift+Enter move between matches. Esc closes the search. Hidden
lines and other files stay outside the search.
For a linked file, choose **Review linked sync**. Check the proposed direction
and select the file to apply it. For other files, choose **Review refresh**
or **Review restore**. Repo Lib
prepares a fresh plan. Only that file starts checked, and only if the same
action and scope still apply and your selection preference allows it.
Other changes, including cleanup, stay unchecked. Cancel to leave them all alone.

| Action | Result after review |
| --- | --- |
| **Add files** or **Add folder** | Save selected untracked files, including ignored files such as `.env`. |
| **Discover new** | Suggest only untracked, non-ignored files missing from both the active profile and Shared. |
| **Sync linked files** | [Review changes in both directions](#sync-linked-files) for the files this worktree shares. Git stays unchanged. |
| **Refresh stored** | Copy worktree changes to the library in the scope shown for each file. |
| **Restore** | Check Git first, then copy saved files back to the worktree. |
| **Restore files only** | Review private copies offline, even with uncommitted changes. Skip tracked paths and leave Git unchanged. |
| **Restore file** in file details | Review just this saved file without updating Git. |
| **Remove saved copy…** in file details | Permanently remove this saved version while keeping the checkout file. Removing an override can expose the shared version again. |

- For ordinary sync operations, the desktop shows both directories and groups
  the affected filenames by action. **Selected changes** counts the checked
  files in each group across all filters and pages. Filter **All changes**
  by action or **Linked warnings** to check one group at a time. Filtering
  alone leaves checkmarks unchanged. Removals in sync reviews
  affect only library copies of files Git now tracks. Select a filename to see
  its line changes in **Unified** or **Split** view. The comparison runs
  from the current destination to the proposed result. File contents stay
  hidden until selected. Use **Hide file contents** to return to the summary.
  In an open preview, press F8 or Shift+F8 to see the next or previous
  matching file, even in another group or page. Use arrow keys, Home, End
  or Page Up and Page Down in the file list to move focus without revealing
  contents. Filtering or paging a previewed file out of view closes it.
  Binary files, non-UTF-8 files, files over 256 KiB, and exceptionally large
  text diffs show file sizes. Previews stay out of session activity.
  For a project-wide sync, proposed changes start checked by default, except
  linked overwrites that need individual approval.
  Uncheck any creation, overwrite or library removal you want to leave for later.
  **Select all files** works across pages. When you filter the list, **Select
  matching files** affects only the matches. A group checkbox changes only
  matches in that group across pages. **Deselect others** clears selections
  outside the filter and keeps checked matches on other pages.
  Shift-click or use Shift+Space to extend a checkbox choice through a range
  on the same page and in the same group. When a linked overwrite carries a
  warning, check it individually. Group, range and **Select other files**
  controls leave those choices alone. The footer counts selections outside the current
  filter or page. Use **Show selected** to check the full
  selection before choosing **Apply**. The result lists files you left out.
  Identical files need no action. Cancellation at
  this review preserves every private file. If a reviewed file changes while the
  window is open, start a new review.
- **Restore** checks the live upstream. A current or locally ahead branch needs
  no Git approval. Only an incoming fast-forward shows the branch, upstream,
  fetch URL, commit range and changed paths for approval. Divergence or a failed
  preflight stops the restore. A completed Git update stays in place if you
  cancel the private-file review.
- When a check needs no action, the project shows the result inline.
- **Session activity** keeps the last 30 results in this window. Filter by
  project, operation, outcome or file result and change the time order.
  **Files changed** includes copies and removals. **To review** finds
  failures, warnings, non-reserved skips and files left out. Totals count
  a path each time it appears. Press Enter in search to open the first
  result, or choose **Expand shown**. Use **Matches only** in long path
  lists or **Open project** to check the files again.
  **Clear activity** asks before removing all results, including hidden ones.
  Switching workspaces clears activity and local checks. The separate
  diagnostic log omits paths and content.
- The connection indicator shows the device's network status. Local tools and
  local Git remotes still work offline. If a remote is unavailable, restore
  stops before overlaying private files. Check the address, connection or Git
  credentials. From a failed Restore, open **Repository settings** to check
  the source. **Retry Restore** rereads the project and requests fresh approval
  for changes. A failed clone can be started again after checking its destination.
- Cancelling or closing the window during work asks the current operation to
  stop and waits for cleanup. Once application of an approved plan starts,
  completed removals and copies remain. Expand a result count to see its paths.

### Settings and recovery

Open **Workspace details** in the sidebar. Use **Find a setting** to search
across tabs and jump to a control. **Changed** narrows the list to customized
settings and shows their current values. Reset one control at a time, or jump
from a shortcut conflict to the action using that key.

- **Preferences → Appearance** offers Dark, Light and System. System follows
  the device setting. New installations start in Dark.
- **Preferences** sets the diff layout and initial file selection. Choose
  **All projects** or a project in the drop-down. A project can inherit either
  setting independently. **Review defaults** inside a project opens its overrides.
  Use **Find a project** to search by name or path, or **Customized** to show
  projects with overrides. **Use global defaults** removes both overrides
  for just that project.
- **Shortcuts** lets you select an action and press a key combination. Press
  Esc to cancel. Remapping Find replaces its `/` alias. Shortcuts use the same
  reviews as the buttons. Use **Find by key** to identify an assignment
  without running the action. **Reset** restores just the selected shortcut.
- **Resume the last view** reopens the last library or project page in the
  same name sort direction, even after visiting **Workspace details** or **Session
  activity**. At startup, an encrypted workspace waits for a successful unlock
  before reopening that location. Switching workspaces clears a pending return.
  Turning it off clears the saved location. Searches, file previews,
  pending approvals and unfinished operations stay closed. Window size,
  position and maximization follow the available displays. Status and size
  sorting last only for the current window.
- Before the first approval, **Edit entries** lets you correct form text.
  Choose options again and check the new review. Passphrase steps cannot
  be reopened this way. If a form fails, use **Edit and retry**. After an
  interruption, **Recover draft** reopens the last form for review. It never
  submits an answer, repeats an approval or resumes a file operation. Check
  for completed changes first. Finishing, cancelling or discarding clears the
  draft. Typing into another form replaces it. Recovery checks the workspace,
  project and relevant profile identities. A new profile with a reused name
  cannot recover the old one’s form.
- **Restore defaults** asks for confirmation before clearing pins and resetting
  appearance, shortcuts, review settings, project overrides, startup and update
  preferences. Your projects, profiles, private files, backups and unfinished
  form stay intact.

Pins use workspace-specific project hashes. Desktop preferences, window state,
project identifiers, pending installation details and up to 100 diagnostic
events live in `repo-lib-desktop.json` in Electron's user data directory.
A draft can contain paths or a repository address. Repo Lib saves form text
there only with operating system encryption. Without a secure keyring, or
while correcting an invalid repository address, the draft stays in memory
and can survive a window crash only while the app process is running.
Keep `REPO_LIB_CONFIG` separate. On first launch, existing desktop review
defaults carry over. **Help & logs** lets you read, copy or clear local
diagnostics and open GitHub to report a bug or suggest an improvement.
The log contains timestamps, operation names, outcomes and general failure
categories. Filter by date, action, outcome or reason. **Needs attention**
shows failures and partial results with recovery advice for the matching
events. **Refresh log** reads recent entries. Copy and clear always apply to the
whole log. A copy includes the version, OS and architecture. Review anything
you post. No diagnostics or crash reports are sent automatically.

### Updating the app

Open **Workspace details → Updates**. Choose **Stable** (the default) or
**Nightly**, then **Check now**. Expand **What’s New** for the running version
or the offered release. Each has its own search. Use **Show context** to see
the surrounding notes. Press Enter or Shift+Enter to move between matches.
Checking the same version again keeps your search and position.
Switching back can offer an older Stable version.
The running build stays the same until you choose **Update and Restart**. Repo Lib
blocks builds that cannot read your profiles, version 3 project archives or
workspace list, including inactive and archived entries. It also blocks
four early 0.3.0 Nightlies that erase drafts and update choices on launch.
If an offer is blocked, keep the current copy and check for a newer release.
Opening an old copy manually bypasses these checks.

On first launch Repo Lib asks whether it may check GitHub at startup and
every six hours while open. **No thanks** and **Allow checks** are both
remembered. Change **Check automatically** anytime. **Show update notices**
controls in-app alerts separately. **Review update** opens the offer and
**Dismiss** hides that version for this session. Manual checks work with both
switches off.

- **Update** prepares the selected build in app data. Check the version and
  choose **Prepare update**. Repo Lib verifies the download and checks that
  the new build can open your workspaces. You can keep using the current app
  until you restart.
- **Update and Restart** replaces the running app at the same location.
  Keep using your existing shortcuts. **Later** leaves the update ready, even
  after you quit. Return through **Restart ready** or **Updates**. Choose
  **Discard update** to cancel a prepared update.
- **Download in background** fetches a single update while you work.
  Automatic downloads need separate permission and automatic checks.
  Turning off permission stops automatic downloads. You can cancel or
  discard a download. Downloads last until you prepare the update or quit.

Repo Lib checks the release digest and `SHA256SUMS`, then uses the system
`tar` to inspect the archive. macOS also uses `ditto` and `codesign`.
Leave personal files outside the app folder. Repo Lib needs room to prepare
a replacement and keep the previous copy until startup succeeds. If the new
app fails to start, Repo Lib tries to restore the previous copy. Check free
space and folder permissions before retrying. Inspect any reported unfinished
folder before removing it.

Linux system installations under `/opt/repo-lib` use PackageKit to apply the
verified DEB or RPM. The package manager controls authorization and may
decline a downgrade. If PackageKit is unavailable, ask your administrator to
update the system package. Portable Linux copies use the app's own updater.

### Uninstalling

Quit Repo Lib. Remove it from **Installed apps** on Windows, move the app
from Applications to the Trash on macOS, or remove `repo-lib-desktop` with
your Linux package manager. For a portable copy, remove only the installation
folder you chose and any shortcuts you created.

Desktop data stays by default. To remove it, open **Workspace details →
Help & logs → Review deletion…** before uninstalling. Interactive per-user
Windows removal also offers this choice. Silent or elevated removals keep
data. Confirm only if you want to delete `repo-lib-desktop.json` for every
copy using the same desktop profile. This clears preferences, pins, session
state, diagnostics, the draft and restart reminders. It leaves projects,
workspace configuration, libraries, backups, other app folders and system
caches untouched.

### Private workspace backups

**Backups** shows the last verified backup made by this desktop app for
the current workspace. CLI backups and copies made elsewhere do not update
this date. The timestamp does not establish that a backup is still available.

For an encrypted workspace, follow [Encrypted backup and recovery](#encrypted-backup-and-recovery).
The instructions below cover **plaintext workspaces**.

On the desktop, expand **Included files** before confirming a transfer.
Search by file, project or profile to check names, scopes and sizes. Select
a project or scope in a row for an exact match. With the list focused, use
Ctrl/Cmd+Page Up or Page Down to switch pages. Filters change what you see.
The whole reviewed workspace transfers.
This also works for encryption and encrypted backups.

> [!WARNING]
> Plaintext backups contain readable files and restore addresses. Store them
> privately outside Git. A checksum can detect damage. Only import backups
> from a source you trust.

Export saves only the active workspace. Switch and export each pair separately.
**Import backup** replaces the active pair's mapping and leaves other workspaces
alone. To keep both pairs available, use **Add workspace → Import a workspace
backup** with a separate worktree.

1. Choose **Workspace details → Backups → Export backup** and select an
   existing private folder. Review each project and restore address, the file
   counts for Shared and active, inactive and archived profiles, and the
   destination. Payload sizes exclude metadata. Export creates a new dated
   folder with `repo-lib-backup.json`
   and `library/`. Keep them together, including hidden files.
2. Have each registered Git project checked out at its original relative
   path under the worktree you want to use. Export and import both check every
   project's index. Resolve tracked copies, missing checkouts or unsafe paths
   before retrying.
3. Choose **Import backup**, the dated folder, the worktree and an existing
   parent for the new private library. Review and approve the change. Repo Lib
   verifies the copies and switches the active configuration last. The
   selected profiles come from the backup. **Restore** separately reviews
   changes to the checkout.

Backups include active projects, shared files, private overrides, active,
inactive and archived profiles and restore addresses. They exclude archived
projects, unregistered files, Git source, unsaved worktree edits, desktop
preferences and diagnostics.
The old library stays in place. If you already have a configuration, import saves
it, including any workspace list, in `previous-config.json` beside the new `library/`.
To reopen the former configuration, close Repo Lib and point `REPO_LIB_CONFIG`
to that file. A failed transfer can leave an incomplete private folder.
Check the reported location before deleting anything.

### Environment profiles

Use profiles when two environments need different bytes at the same path, such
as `.env` for Development and Staging. Profiles belong to one project. The CLI
and desktop use the same active selection. Switching affects private files in
the current checkout and leaves the Git branch alone.

> [!IMPORTANT]
> [Export a workspace backup](#private-workspace-backups) before creating a profile.
> Confirming the first profile upgrades only the active workspace to configuration
> version 2. Repo Lib 0.2.0 and older clients cannot open it. To try a nightly in
> isolation, close the desktop app and choose a separate `REPO_LIB_CONFIG`,
> library and worktree. Profiles use the library's storage format. Their names
> stay in the configuration. They provide no separate access control.

1. Open the project and choose **New profile**. The first profile becomes active.
   Existing copies stay **Shared**. For example, all environments can use the
   same `.vscode/settings.json`.
2. Select the shared `.env` filename, then **Customize**. Review the new profile copy.
   It uses the worktree version if present and the saved shared version otherwise.
   Files added for the first time while a named profile is active belong to that
   profile. To add an ignored `.env`, choose **Add files**.
3. Create another profile to start from shared files, or choose **Manage** and
   **Duplicate** to copy the active profile's saved overrides. Creating another
   profile while one is active leaves the current environment in place.
4. Select the destination under **Active profile**. Review the replacements,
   creations and removals as a single change. Switches touch only the paths
   specific to either environment. A file unique to the outgoing profile stays
   saved there when it leaves the worktree. Switching back brings it back.
   If no files need to change, the selection takes effect immediately.

Open **Manage** to switch, rename or archive a profile. With more than five
profiles, search by name or status (`active`, `available` or `archived`).
You can also switch to a profile from **Quick switcher**. Both routes use
the same review as the selector.

**Refresh stored** updates each file in the scope shown beside it. Updating a
shared copy affects every profile that inherits it. Customize it first to keep
a local change specific to one environment. Select **Shared** to work directly
on the common files.

| Profile action | Effect after approval |
| --- | --- |
| **Make shared** or **Replace shared** | Promotes the saved profile copy to Shared and removes its redundant override. Other overrides remain independent. |
| **Use shared** | Permanently discards the override and puts the shared version in the worktree if needed. |
| **Archive** in **Manage** | Hides an inactive profile from the selector and preserves its files. **Unarchive** restores the choice. |

If switching would discard unsaved work, the app lists the affected paths and
stops. Save the changes in the correct scope or move them aside. A switch
rechecks the reviewed files and index, changes the active selection last, and
tries to undo its own writes on failure. It leaves newer edits alone and reports
any paths that need inspection. A crash or power failure can interrupt recovery.

The ordinary mirrored project directory holds shared files. Overrides live under
`.repo-lib-profiles/<id>/<project>/` inside the library. The configuration maps
IDs to names, so renaming a profile moves no files. Keep this hidden directory
in private backups and avoid editing the storage layout by hand. A newly tracked
file is eligible for library cleanup in **every** profile, including archived ones.
Review each named copy independently. Skipping one leaves it for a later sync.

### Working with remotes

Open a project and select **Repository settings** to see its local branch,
upstream, configured fetch URLs, and the source used by **Restore**. Opening
settings reads local Git state and can identify an uncommitted tracked change,
detached checkout, missing upstream, or stale source association before a restore.
**Check again** rereads local Git settings without contacting the remote.
Ahead and behind counts compare commits with the locally known upstream.
They can be out of date until Git fetches. Shallow or incomplete history
may leave counts unavailable. If Git needs missing objects to read the index
or the current commit, Restore stops at the local check. Make those objects
available in Git and retry.
**Branch remote** marks the first fetch URL Git uses for the upstream.
**Restore source** marks the approved address. With five or more fetch URLs,
search by name or URL and filter by role, **Additional URLs** or **Needs
repair**. If no URL is usable, update one in Git or add a remote first.
When local checks pass, **Check and restore…** starts the usual live check
and review. In long choice lists, type to filter and press Down to move to
the choices. If your previous choice disappears, select a new one before continuing.

1. **Add remote** saves a name and fetch address in Git configuration shared by linked worktrees. Use an HTTPS,
   HTTP, SSH or `git://` URL, an SCP-style address such as `git@host:team/project.git`,
   a file URL, or an absolute local repository path. For a local repository,
   **Browse…** fills the address in **Clone repository** or **Add remote**.
   Configure hosted access
   with your Git credential helper or SSH agent. Embedded HTTP credentials,
   passwords and URL query strings are rejected for new connections.
2. **Choose restore source** selects the exact fetch URL saved in the library.
   You can also choose **Use as source** beside a fetch URL. Check the name and
   address before confirming. If the URL changes, reopen settings and try again.
   This leaves the current branch and upstream untouched.
   The change takes effect for both the desktop and CLI. Private documents stay
   on this machine.
3. **Set upstream** fetches the named remote branch and sets the current local
   branch to track it. The prompt shows both branches and the URL. This changes
   Git configuration shared with other Git tools. If one remote name has
   multiple fetch URLs, give a secondary URL its own name to track it. For a
   custom fetch refspec, configure the upstream with Git. A later **Restore**
   asks for approval only if a fast-forward would advance the branch.

Cloning requires a new top-level folder name in the configured worktree and
an unused matching library path. If registration fails after Git finishes,
the checkout is preserved. Inspect it and use **Add project** to register it.

## Encrypted libraries

Use a build that shows `repo-lib vault --help`. The published 0.3.0
release predates these commands. To try the current source, follow
[Development](#development) and substitute `node /absolute/path/to/dist/cli.js`
for `repo-lib`. Update **every** client before changing an existing setup.
The first encrypted workspace uses a newer workspace list format, even if
it is the only entry. Earlier clients cannot open that list.

### Create, encrypt or link

| Starting point | Desktop | CLI |
| --- | --- | --- |
| A new worktree | **Set up library → Create an encrypted library** | `repo-lib vault create Personal` |
| An existing plaintext workspace | **Encryption → Encrypt library…** | `repo-lib vault encrypt` |
| Another worktree using this library | **Encryption → Link worktree…** | `repo-lib vault link Client` |
| Review this worktree and available files | **Encryption → Library details** | `repo-lib vault info` |

Choose a private **local** folder outside every worktree and Git checkout.
Use its real path. Create and encrypt need a new or empty destination. Link
uses the exact existing encrypted folder with a different worktree. Review
the folders before confirming. Use a unique passphrase of at least 12
characters and retain it somewhere safe. **There is no password reset.**

Create and link start with an empty private view. Add or register each project
when you need it. Encrypt checks active projects, Git indexes, saved
files, profile overrides and restore addresses. It copies them into the
new library and verifies the result before switching the configuration.
Your checkout and the **original plaintext library stay in place**. Protect
the original and any earlier backups. Archived projects stay in the original
plaintext library. When any are excluded, Repo Lib also saves that workspace’s
original configuration as `before-encryption-<id>.json` beside your configuration.
The review shows the exact path. Keep it private with the original library.
Check `repo-lib status --full` in each active project and make an encrypted
backup. Preserve the plaintext library while it holds excluded files you need.

**What the passphrase protects.** File contents, saved filenames, restore
addresses, membership and the library directory listing are encrypted
inside `.repo-lib-vault/library.sqlite`. Never edit or sync its internal files.
The outer folder name, database size, update times, random identifiers and
chunk counts remain observable. The separate configuration still records
roots, project and profile names, selections and IDs. Worktree files, Git,
terminal output and earlier plaintext copies keep their own protections.
Use disk encryption and local access controls for those.

### Share selected files

Private means a separate saved view per worktree. **Anyone with the library
passphrase can decrypt all members' data.** Use separate libraries and keys
when people need different access rights. Linking two worktrees alone never
shares a saved file, even when relative project and file names match.

For example, suppose both worktrees have a Git project called `site`. With
`Personal` active, run these commands in its `site` checkout. The first two
save a private file and a file you intend to offer.

```sh
repo-lib add .env
repo-lib add .vscode/settings.json
repo-lib vault share .vscode/settings.json
repo-lib workspace switch Client
```

Now change to the **Client** checkout of `site`. Joining adds the saved version
to this worktree's library view. Check the changes before restoring.

```sh
repo-lib vault join .vscode/settings.json
repo-lib status
repo-lib vault sync .vscode/settings.json
```

To browse available files without typing a path, use `repo-lib vault join --pick`
in the target checkout. Canceling the picker leaves the project unchanged.
For an unregistered checkout, review the project and its restore address
first. If you approve registration, it stays in place even if you decline
the separate file link. To join a file literally named `--pick`, use
`repo-lib vault join -- --pick`.

In the desktop app choose **Share with worktrees** on the saved file, then
**Join shared file…** in the other project. Use the same project-relative path
in both checkouts. A private saved copy already at that path blocks joining.
A linked file has one saved version. A reviewed update from any member
changes that version for all joined worktrees. Other checkouts change only
when you restore or sync them. Cleanup of a tracked file affects just the current
member's copy. To keep the current version privately and stop participating,
choose **Detach** or run `repo-lib vault detach .vscode/settings.json`.

The base profile, called `Shared` in profile commands, supplies defaults
**within one workspace**. Profile overrides always stay private. Promoting
an override to an already linked base updates the saved file for its linked
worktrees. Restore addresses are independent for each project and worktree.

### Sync linked files

Each checkout keeps **ordinary files**. Editors can replace them on save and
work offline. The encrypted library has no plaintext target for a symlink.
Locking the library leaves files already restored to a checkout in place.

Choose **Sync linked files** in the project or run this command inside a
registered checkout.

```sh
repo-lib vault sync
```

Review changes in both directions together. Only explicitly linked base
files visible in the current profile participate. The desktop lets you
uncheck individual changes. The terminal asks about the listed changes
together. Neither path updates Git, discovers files, deletes a missing
file from the library or writes into another checkout.

| What changed since this worktree last matched the saved file | What sync proposes |
| --- | --- |
| Only the worktree | Update the library for all joined worktrees. |
| Only the library | Replace this worktree’s copy. |
| The worktree file is missing | Restore it here, including after a new join. |
| Both copies match again | Remember the match if needed. Neither file is rewritten. |
| Both changed differently, or the previous match is unknown | Leave both alone in project-wide sync. Review this file separately. |

For a conflict, filter by **Needs a choice**, select **Compare** and
**Review linked sync**, or expand the file and choose **Resolve**.
In a terminal, name just that file.

```sh
repo-lib vault sync .vscode/settings.json
```

Keep both copies unchanged, use your local version for everyone who joined,
or use the saved version here. Review the direction before confirming.
To combine edits yourself, keep both unchanged, edit your worktree file
and run the single-file review again. To keep separate versions, detach
before saving your edits. Regular **Refresh stored** and **Restore** still
choose a single direction. A linked overwrite that risks losing changes or
has no known match starts unchecked in those desktop reviews.

Repo Lib stores a fingerprint of the last confirmed match for each worktree
inside the encrypted library. A new join never inherits another worktree's
history. A file that already differs at join time needs an explicit choice.
If another client saves during review, check again. Each checkout file is
replaced separately. If a later step fails, inspect any reported restores
and run sync again to review the remaining changes.

Restoring a missing linked file requires a worktree filesystem that supports
hard links. Repo Lib stages a complete file beside its destination, creates
the final name only if it is still free, then removes the temporary name.
This never links two checkouts or connects a checkout directly to the vault.
An existing file is checked again before replacement. Avoid editing it or
staging it with Git during the final write.

### Unlock and automate

The desktop asks for a passphrase when locked. The masked field warns when
Caps Lock is on. A new passphrase needs at least 12 characters. If an unlock
fails, **Try unlocking again** opens a fresh, empty field. **Lock** clears
the cached key and private views. In a private terminal, the CLI prompts for each
command that needs the library. Even `status --json` can prompt when all
three streams use the terminal. It sends the prompt to standard error and
keeps standard output available for JSON.

For automation or redirected output, set `REPO_LIB_KEY_FILE` to the
**absolute path of a protected file containing the same passphrase** in
plaintext. Never put the passphrase in an argument or environment variable.

Keep the file outside all worktrees, libraries, backups and Git checkouts,
separate from the configuration. Use a private parent directory, no links,
one UTF-8 line of up to 4,096 bytes and optionally one LF or CRLF ending.
On POSIX the file must belong to the current user with mode `0400` or `0600`.
On Windows use a full local path and a protected ACL without inheritance.
Grant the current user Read or Full Control and OWNER RIGHTS only Read
Permissions (`RC`). Only SYSTEM and Administrators may have additional Read
or Full Control entries. If your environment cannot enforce these permissions,
use the terminal prompt.

With the file already secured, run a read-only check inside the project.

```sh
REPO_LIB_KEY_FILE="$HOME/.config/private/repo-lib.pass" repo-lib status --json
```

A missing, unsafe or incorrect file stops unlocking. Approval prompts still
require a terminal. Unset `REPO_LIB_KEY_FILE` for interactive use, especially
when entering different passphrases for a backup and a working library.
The desktop holds the unlocked key in memory. Locking, switching workspaces,
closing the app or putting the computer to sleep clears it. Repo Lib also
checks on wake in case the sleep notification was missed. Unlock again and
review interrupted work from the start. Changes already written to the
checkout or Git remain. Keep script output private because it contains names.

### Encrypted backup and recovery

Run `repo-lib vault backup` or open **Backups** in the encrypted workspace.
Choose a new or empty destination and protect its passphrase. Each backup
includes only the active worktree's unarchived projects, restore addresses
and saved files, including inactive and archived profile overrides. Linked
files become independent private copies. Repeat for each worktree you need.
Live worktree edits, Git source and other members' private files are excluded.
Plaintext export is disabled for an encrypted workspace.

During a transfer, the byte count can advance while a large file is still
being copied. Verification checks the encrypted copy and then rechecks the
source. Wait for the success message before using the backup.

Use `repo-lib vault recover` or open **Backups**. Choose **Import backup…**
in an encrypted workspace or **Recover encrypted backup…** from a plaintext
workspace or before setup. Select the backup, a separate new library folder
and a worktree with matching Git
checkouts. Review the scope and credentials. Recovery verifies the result
and activates a new workspace. It leaves the old library, the backup and
your checkouts untouched. Review `status` and `pull` separately. To change a
passphrase, create a backup and recover with a new passphrase into separate
folders. Existing copies remain readable with their original credentials.

### Verify saved files

Choose **Verify saved files** under **Encryption** or in **Backups** after
unlocking the library. You can also run `repo-lib vault verify` to
read and authenticate the active worktree's encrypted files and restore
addresses, including archived projects and all profiles. The check reports
totals without listing
filenames. It leaves Git, checkout files and the saved revision untouched.
It does not compare with the worktree or check files private to other members.
Switch workspaces to check another member. If another writer publishes a
change during verification, run the check again against the new snapshot.

### Concurrent writes and interruptions

Use one physical database on a local filesystem with reliable locking.
Keep it off network mounts and cloud sync services. Threads and processes
can review the same library at once, even with different `REPO_LIB_CONFIG`
files. Each worktree should have a single authoritative configuration.
Clients using one config share its active selection. For independent
selections, use separate config files and **link** distinct worktrees.

A write takes the configuration lock and then a SQLite writer reservation.
It checks the exact encrypted snapshot from review before publishing any
library changes. A change anywhere in the library can invalidate a review.
If the library is busy or has changed, reload, check the current files
and approve again. The app never reapplies a stale approval. A commit can
succeed just before a crash, so check the saved state before retrying.
Never remove SQLite journal files or replace a live database.

If setup committed but the new workspace is missing, keep the encrypted
folder. Repeat the same setup with the same configuration, name, original
folders, input files and credentials for a fresh review. A mismatched or
incomplete copy cannot be adopted. Inspect it and use a new destination.
See [configuration recovery](#concepts) for a leftover `.sync-lock`.

The [concurrency model and checks](verification/vault-protocol.md) cover
publication and file membership among cooperating clients. Git updates,
worktree edits and configuration writes are separate operations. A database
rollback cannot reverse them. Check these separately after interruption.

## Concepts

- The **worktree root** contains normal Git projects.
- The **library root** mirrors project paths beneath the worktree root.
  In an encrypted library this layout exists inside the database. Only the
  active worktree's view appears to the application.
- Each registered remote-backed project has a reserved `remote-repo.txt` file
  containing its selected Git fetch URL.
- Tracked Git files are never stored in the library. This includes files staged
  for addition and files deleted from disk but still present in the index.
  On a case-insensitive checkout, `secret.env` is protected if Git tracks
  `Secret.env`. If your checkout can distinguish two names that the library
  treats as one, check the spelling of the stored file before retrying cleanup.
- Nested Git repositories, submodules, and linked worktrees are separate
  projects. Register a child checkout separately to store or restore its files.
  Parent operations also protect bare repositories and separate Git administration
  directories in either tree. Detection uses the on-disk layout, including
  `HEAD` with `objects` and `refs`, or `HEAD` with `commondir` and `gitdir`.
  A folder name ending in `.git` alone is eligible for storage.
  Both configured roots must be outside Git administration directories.
- Windows project registration and boundaries ignore path casing; duplicate
  registrations with different casing are rejected.
  Native containment and registered-project identity in both roots are checked
  before using a Git root: distinct names such as `k`/`K`, or `a`/`A` in a case-sensitive Windows
  directory, must not select another project's index or library payload.
  If the two roots disagree about case identity, correct the registered spelling
  or directory names before retrying; repo-lib does not merge different mirrors.
- Project paths cannot contain reserved `.git`, `.repo-lib-profiles`, `.repo-lib-vault` or `remote-repo.txt` segments.
  These names are reserved in any letter case in both project paths and saved files.
  Project commands stop if the library is inside a checkout, contains a `.git` entry
  or a mapped library project sits at or beneath a nested Git repository.
- POSIX project directory names containing literal backslashes are rejected:
  portable project paths must map back to the exact Git root. This check also
  applies to indexed submodules, including uninitialized ones, before pruning.
- Filename bytes must be valid UTF-8. Unsupported names in Git path output or
  directory discovery cause an error instead of mapping to another file. The same
  check applies when resolving directory aliases and the current working directory.
- Paths and remote URLs must contain well-formed Unicode. Unpaired UTF-16
  surrogates, including escaped values in configuration JSON, are rejected
  instead of silently resolving to replacement-character names.
- The current project is determined from the current directory with Git's
  project root. It must be beneath the configured worktree root. `add`, `push`,
  and `pull` register projects on first use. `list` and `status` require an existing entry.

Repo Lib stores the [workspaces](#workspaces) and active selection in the
operating system's user configuration directory. Changing directories never
switches workspaces.

`REPO_LIB_CONFIG` selects a different configuration file and its own workspace
list. Keep the file and its adjacent `.sync-lock` directory outside every root,
including through directory aliases. This applies to both the file and the
directory entry replaced during a save. Configuration inside any root is
rejected so registration cannot overwrite source or payload,
and synchronization cannot copy or prune the active configuration. To relocate
an existing configuration, move it outside all roots and update the override.
Configuration must be a regular file containing valid UTF-8 JSON. Devices,
FIFOs, and directories are rejected before reading or replacement. Loading
malformed bytes fails rather than silently changing project or root names.
Project lists saved under another system locale remain readable. New saves use
stable UTF-8 byte ordering; loading does not rewrite existing configuration.
Loading validates the stored project list once without sorting it again.
Project lookup compares validated relative names and constructs absolute paths
only for matching descendants. `list` reuses those descendants when adding
boundaries from the current Git index.

Before saving a first-use project registration, repo-lib checks that the
configuration still matches the settings it loaded, and checks again after
staging the update. Changed, removed, or unreadable configuration stops the
command before payload synchronization; newer contents are preserved. Retry
after other writers have stopped. A remote marker already created remains.
The desktop and CLI share a write lock beside the configuration during
initial setup, workspace changes, registration, Git fast-forwards, sync writes, profile updates
and backup transfers. An interrupted operation can
leave an empty `.sync-lock` directory. Close other instances, inspect the
worktree, active profile and saved copies, then remove only that empty
directory if no writer is running. Git clients and external editors do not use
this lock.

First-use registration creates a missing remote marker exclusively. If a marker
appears while you select a remote, the command stops and preserves it, including
an unfinished marker. Inspect that association before retrying.

## Quick start

For the nightly CLI, download the matching `-cli.tgz` asset, verify its
checksum and install that file. Substitute the actual path below.

```sh
pnpm add --global ./repo-lib-VERSION-cli.tgz
repo-lib --version
```

For the published npm CLI, run the following command. Its features may lag
behind GitHub releases.

```sh
npx @alexissliwak/repo-lib init
```

You can also install it globally with pnpm:

```sh
pnpm add --global @alexissliwak/repo-lib
repo-lib --help
```

For a new private library, run `repo-lib init` and choose **Create an encrypted
library**. You can also [link or recover an encrypted library](#create-encrypt-or-link).
The two plaintext options are available for existing workflows.

1. **Create an empty plaintext library** records the library and worktree roots without
   importing project payload.
2. **Build a plaintext library from an existing worktree** discovers Git projects under the chosen
   worktree. A project with one remote is associated automatically; if it has
   several, you select one. Only `remote-repo.txt` markers are created—tracked
   and untracked worktree files are not copied.

If a discovered repository has no remote, `init` explains that its tracked
source will not be backed up and asks whether to register it as local-only. You
can add a Git remote later and run `npx @alexissliwak/repo-lib push`.

A new library needs a new or empty destination outside the worktree.
Initialization validates the selected project registrations before publishing
the library. On Windows, selected project names that differ only by case cannot
share a registration, even when the worktree filesystem stores them separately.

If an initially missing library destination appears while initialization waits
for your choices, initialization stops and preserves that directory.
If the selected worktree directory is moved, replaced, or redirected during
registration choices, initialization stops before publishing those registrations.
Initialization also checks that its temporary directory and ancestors have not
been replaced or redirected before writing, publishing, or cleaning it. If safe
cleanup cannot be confirmed, it preserves the path and reports it for inspection.

Directory input preserves significant spaces. `~` and `~/` expand to your home
directory; enter directory names without surrounding shell quotes.

Discovery skips the contents of `.git` directories in any letter case.

## Commands

Run project commands from anywhere inside the intended Git project.

In a choice list, type words in any order or paste a path with either slash
style. The current choice stays highlighted while it matches. Use Up, Down,
Home, End or Page Up and Page Down to move through choices, then press Enter.

In filters and ordinary text fields, Left and Right move the cursor. Add Ctrl
to move by word or path component. Ctrl+A and Ctrl+E jump to the start and
end. Ctrl+W deletes the previous word, Ctrl+Delete the next and Ctrl+K the
rest of the line. Ctrl+U clears the field. Esc or Ctrl+D cancels the prompt.

At confirmation, press Y to approve or N or Enter to decline. If another confirmation follows
an approval, press Space then Y to approve it. Wait for the review to appear.
The terminal ignores early input and reported pastes at confirmations. Passphrases require private terminal input,
output and error streams or a [protected key file](#unlock-and-automate).

### `repo-lib init`

Interactively creates the active configuration and optionally discovers
projects in an existing worktree.

```sh
npx @alexissliwak/repo-lib init
```

Setup shows the storage format and asks for approval. New libraries start
without checkout payload. Setup refuses to replace an existing configuration.
Use `repo-lib workspace add <name>` for another worktree and library.

In plaintext mode an existing empty library directory is retained, including its ownership and
access permissions. Registration choices are collected before creating entries;
new directories and markers are created exclusively. If entry creation fails,
completed entries remain and the command reports the preserved location. A failed
new-marker write can leave an incomplete marker; inspect preserved entries before
retrying. Configuration is not saved until all entries have been created.
Remote discovery checks up to four repositories at once. It reads ordinary
fetch URLs together. If Git needs to expand addresses, Repo Lib asks Git to
resolve up to four remotes per repository at a time.

If configuration saving fails after the library directory is created, that
directory and its contents are preserved. The command reports its location and
fails; inspect the preserved files before retrying. A non-empty library still
cannot be used as an initialization destination.

### `repo-lib vault`

Run `repo-lib vault --help` for all commands. See [Encrypted libraries](#encrypted-libraries)
for setup, sharing, protected key files, backups and recovery.

### `repo-lib workspace`

After setup, manage [workspaces](#workspaces) from any directory. Run
`repo-lib workspace` or `repo-lib workspace list` to see both roots, project
counts and the active or archived status of each pair.

```sh
repo-lib workspace list
repo-lib workspace rename Default Personal
repo-lib workspace add "Client work"
repo-lib workspace switch Personal
repo-lib workspace archive "Client work"
repo-lib workspace unarchive "Client work"
```

`add` prompts for setup and activates the new pair. Names are case-insensitive
and limited to 48 characters. To switch, both of the target folders must be
available. You can still list workspaces and switch away from a disconnected
drive. Project commands use the active worktree and reject checkouts outside it.

### `repo-lib project`

Run from any directory. Use exact project paths from the list, relative to the
worktree root. Each change requires a separate review.

```sh
repo-lib project list
repo-lib project reclone team/web
repo-lib project move team/api services/api
repo-lib project archive old/site
repo-lib project unarchive old/site
```

- `reclone` uses the saved address when the checkout folder is absent. It
  creates a fresh clone of the remote's default branch. Local commits,
  unpushed branches and worktree edits cannot be recovered this way.
- `move` reconnects a missing project to a separate checkout you already
  moved within the worktree. Its Git remotes must include the saved address
  if there is one. Check the destination yourself for a local-only project.
  The new checkout must be outside other registered projects. An entry with
  registered children cannot be moved this way.
- Reconnecting copies and verifies all saved layers, including archived
  profiles, then archives the old project. Links stay with the original.
  New copies are private. A retry can reuse a complete matching copy after
  fresh review. If interrupted, inspect any reported private folders before
  retrying. Repo Lib refuses to merge a different destination.
- `archive` keeps the checkout, address and saved files. Active checks and
  backups exclude the project until `unarchive`. Review the
  [version requirement](#recover-or-archive-a-project) first.

### `repo-lib export` and `repo-lib import`

These interactive commands cover plaintext libraries. For encrypted workspaces use
[`vault backup` and `vault recover`](#encrypted-backup-and-recovery). Run the plaintext commands from any
directory in a terminal. Both use the same [backup checks and confirmation](#private-workspace-backups)
as the desktop. Provide directories at the prompts.

```sh
repo-lib export
repo-lib import
```

Export asks for an existing destination parent. Import asks for the backup,
an existing worktree with matching checkouts and a parent for the new library.
You can import before setup. To add a backup alongside existing workspaces,
run `repo-lib workspace add <name>` and choose **Import a workspace backup**.

### `repo-lib add <path...>`

Explicitly adds files or directories from the current project to its library:

```sh
npx @alexissliwak/repo-lib add .env config/local.json private-certs/
```

Directories are traversed recursively. Only untracked regular files are copied.
Explicitly named ignored files are eligible, which makes `add` the appropriate
command for `.env` and similar files. Tracked files, `.git`,
`remote-repo.txt`, and nested projects are skipped. Directory walks skip links
and junctions; explicitly selecting a link or a path through one is rejected.
An explicit selection stops at the first reserved or child-project boundary,
including when the named file beneath it is missing.

All paths must remain inside the current Git project.

Before copying, `add` checks all selected destinations for type conflicts and
previews differing library files. Replacing them requires confirmation.
Files with identical contents are left untouched, including their timestamps.
Repeated selections of the same file are copied once, including case variants
on Windows. Overlapping directory selections share one traversal per subtree;
each explicitly selected path is still checked for safety.
If distinct Windows filenames share a comparison key, `add` rejects
the ambiguous selection instead of silently omitting a file. Rename one before
selecting them together; ordinary aliases of the same file remain supported.
Completed traversal lookup follows path ancestors, avoiding pairwise comparisons
when many separate directories are selected.

### `repo-lib profile`

Use the CLI tarball from the same [nightly](https://github.com/AlexisSliwak/repo-lib/releases)
as the desktop app, or [build from source](#development). Run these commands
inside a registered project with a shared `.env`. File arguments use the exact
project-relative path printed by `repo-lib list`, even from a subdirectory.

```sh
repo-lib profile list
repo-lib profile create Development
repo-lib profile customize .env
repo-lib profile duplicate Staging
repo-lib profile switch Staging
repo-lib profile rename Development Local
repo-lib profile archive Local
repo-lib profile unarchive Local
repo-lib profile switch Shared
```

An asterisk marks the active profile. Listing profiles and switching to the
already active profile check the project and storage without scanning saved
files. Use `repo-lib status` for a file comparison.

`repo-lib profile share .env` promotes
the active override to Shared. `repo-lib profile reset .env` discards the
override and uses the shared version. Review the stated effects before
confirming either command. See [Environment profiles](#environment-profiles)
for recovery and compatibility details.

### `repo-lib push [--all]`

Updates the library from the current worktree:

```sh
# Refresh only payload already represented in the library
npx @alexissliwak/repo-lib push

# Also discover new, non-ignored untracked files
npx @alexissliwak/repo-lib push --all
```

If Git now tracks a stored path, the library copy may contain different data.
The CLI lists every proposed removal, including shared and archived copies,
and asks for approval even on projects without profiles. It shows differing
destinations in the same review. Desktop reviews allow individual selections.
After approval, both forms recheck the index and stored files, remove only the
approved copies and prune empty parent directories before copying.

`push` reads index membership and identifies indexed child projects after
remote selection and local-only approval. Only exact indexed files are removed.
If an indexed file has a directory at the matching library path, cleanup stops
with a type-conflict error and preserves that directory. Its descendants can be
the only remaining copies of untracked files; they are never recursively deleted.
Move the conflicting library directory to a safe location before retrying.
Cleanup preserves child projects, including indexed
submodules that have not been initialized, and refuses to remove a directory
containing protected metadata, links, or special files. Special entries such as
FIFOs, sockets, and devices are preserved even when their exact name is tracked;
they are reported as skipped rather than deleted as ordinary payload.
An exact indexed library link or junction is also preserved and reported as
skipped. A linked ancestor in either tree blocks cleanup before the command inspects
anything through that link.
Cleanup also preserves nested worktree
projects whose library mirrors have no Git marker, including inside a directory replacing an indexed
file. The default form updates existing
library payload when the corresponding worktree file still exists; a library
file is preserved when its worktree counterpart is missing.

Cleanup skips absent library subtrees using directory listings collected within
the current operation. Paths that might contain payload retain live safety checks
before removal; listings are not reused by later commands.

`push` checks all eligible destinations for type conflicts before asking to
overwrite files or remove tracked copies. Declining leaves all payload intact.
Any completed project registration stays in place.

`--all` additionally previews and asks before copying new, non-ignored,
untracked files. The preview lists eligible file names and their total size;
links and other non-files are excluded from the approval count.
After approval, Repo Lib rechecks the files and Git’s ignore rules. If a file
changed, disappeared or became ineligible, the command stops before removing
tracked copies or copying any payload.
Retry to preview the current additions. Use `repo-lib add` to select an ignored
file explicitly.
Bulk discovery checks directory boundaries in both trees, skips Git-ignored
directories, and asks Git about the remaining candidate filenames. **Discover
new** can offer files beside a link or junction without listing its contents.
On Windows, if a link or junction has replaced a saved file, `push --all` stops
before copying or pruning, even if Git ignores that file. Check the original
path before retrying.
When a directory belongs to a child project, its name can appear as a skipped directory.
Identical library files are left untouched and are not counted as copied.
On Windows, bulk discovery recognizes existing payload regardless of filename
casing, so case variants do not appear as new additions or duplicate copies.
Ambiguous case collisions between distinct names stop `push` before removing
or copying any payload.

For a local-only project, `push` warns that tracked source is not backed up and
asks for confirmation. If remotes have since been added, it creates a marker
after selecting the intended remote when necessary. An existing marker that no
longer matches any configured remote is treated as an error.

### `repo-lib restore`

Restore saved files in a registered checkout without updating Git. Use this
when you are offline, have local edits or do not have a matching upstream.
The local Git index must still be readable. Tracked paths are skipped and
their library copies stay saved.

```sh
repo-lib restore --path .env
repo-lib restore --path config --path .env.local
repo-lib restore
```

Use project-relative saved file or folder names. Omit `--path` to review
the whole active profile, including inherited files. Review both new files
and replacements before copying. Use `repo-lib pull` for the normal Git check
and tracked cleanup.

### `repo-lib diff <file>`

Run `repo-lib diff .env` in a private interactive terminal. After you approve,
checkout lines appear with `-` and saved lines with `+`. Contents can remain
in terminal scrollback. Redirection is disabled. Repo Lib hides tracked and
binary files and skips previews over 256 KiB per file. It also limits the
size of the displayed changes. Comparing a file approves no writes.

### `repo-lib remove <file>`

Run `repo-lib remove .env` to permanently remove one exact saved copy from
the active project. Use `repo-lib list` for names and `--` before a name
starting with a dash. The checkout stays unchanged. There is no undo.

Check the scope before confirming. Removing an override may make a shared
copy visible to future restores. Removing a shared copy affects every
profile that inherits it. Other worktrees retain their linked copies.
To save a remaining local copy again, use `repo-lib add .env`.

### `repo-lib pull`

Updates tracked source and then overlays the current project's library payload:

```sh
npx @alexissliwak/repo-lib pull
```

For a remote-backed project, `pull` requires:

- a clean tracked worktree;
- an attached branch with an upstream; and
- an upstream remote URL matching `remote-repo.txt`.

A tag with the same name as the current branch does not change which branch's
upstream configuration is used.

Tracked changes inside submodules also block pull, even when Git's status
configuration hides them. Untracked submodule files do not block pull.

Before fetching, repo-lib also checks Git's interpretation of the selected URL
without contacting the remote. If it resolves to a different repository through
another remote name or a chained `insteadOf` rewrite, pull stops before fetching.
Use an unambiguous URL (an absolute path for a local repository) and correct
chained rewrite rules before retrying. Ordinary URL rewrites remain supported.

The desktop first checks the live upstream ref and skips fetching when its
commit already matches HEAD. The CLI fetches directly. When the upstream is
behind, local commits stay in place. For an incoming update, Repo Lib pins the
fetched commit and merges it with fast-forward-only
and ignored-file overwrite protection, including when a custom fetch mapping
renames the remote-tracking branch. If incoming tracked source would overwrite
an ignored local file or directory, the update fails and both worktree and library
payload are preserved. Move the conflicting local payload to a safe location
outside the project before retrying. A rejected collision leaves the current
branch unchanged, though fetched objects and references may remain.
If Git cannot fast-forward, no library payload is overlaid. After Git succeeds,
Repo Lib rechecks the index, prunes approved tracked copies, and restores the
selected untracked files for the current environment.

Before asking to fast-forward, the desktop checks incoming additions for
untracked files in the way, including ignored files and files inside directories
that Git would replace. Move the listed file aside, then retry Restore. The
desktop checks again after approval.

Before fast-forwarding, repo-lib checks the fetched commit for paths that
would change a nested checkout or cover a registered child directory. A
collision stops the parent branch update and the private-file restore. A parent
can update its submodule pointer while the child stays at its current checkout.

The CLI previews differing untracked destinations and any library copies
that Git now tracks. One confirmation covers both overwrites and permanent
removals, even when the only change is a removal. Declining leaves private
files intact. A completed Git update stays in place. After approval, Repo Lib
checks the branch, index and file state again before applying changes.

Existing files are compared once while planning the overlay. Identical files
keep their contents and timestamps and are not counted as restored. Repo Lib
checks file and directory conflicts and linked ancestors before copying.
Unregistered nested Git worktrees are excluded from the overlay as well.

For a local-only project, no Git pull is attempted. The command warns that
tracked source cannot be restored and offers the same payload overlay flow.

### `repo-lib status [--full] [--json]`

Run inside a registered project to compare the active profile and inherited
shared files with your checkout. The check reads local files and the Git index.
It never fetches, writes files, registers projects or discovers new files.

```sh
repo-lib status
repo-lib status --full
repo-lib status --json
repo-lib status --linked --changed
repo-lib status --path config --path .env --summary --check
repo-lib status --full --changed --json --check
repo-lib status --all-projects --summary --check
```

The text report groups differences and files that need attention. The default
comparison budget is 32 MiB per side. Add `--full` to lift it, including in
JSON mode. Combine these flags as needed.

- `--all-projects` checks every active project in the workspace from any
  directory. Paths and the comparison budget apply per project. An
  unavailable checkout does not stop the others and counts for `--check`.
  JSON wraps the reports in a `projects` array. Each entry includes
  `project` and either its normal report or `"unavailable": true`.
- `--path <path>` selects an exact saved file or all files under a folder.
  Use the spelling from the project root, even in a subdirectory. Repeat
  the flag to combine paths. Overlapping matches appear once. Only selected
  files count toward the comparison budget. Wildcards do not expand inside
  Repo Lib. Use `--path=-name` for a name starting with a dash.
- `--summary` gives the profile, counts, linked changes and next steps without
  listing filenames. Choose either `--summary` or `--json`.
- `--linked` checks only linked base files visible in the active profile.
  It applies before the size budget. Private files and overrides stay out.
  Unsafe profile storage still stops the check. Run ordinary `repo-lib status`
  in a private terminal to see details.
- `--changed` hides matches and keeps incomplete checks. JSON file lists
  and counts cover only the reported rows.
- `--check` returns `3` if a selected file differs, is missing, is tracked by
  Git or could not be checked. A matching or empty selection returns `0`.
  Without this flag a completed comparison returns `0` even with differences.
  An operational error still returns `1`.

These filters apply only to the report. A later `push` or `pull` still
reviews the whole project. To investigate a failed filtered check, run
`repo-lib status` in a private terminal for details.

`--json` writes one object to standard output. `profile` holds the current
name or `Shared`. `counts` gives a total for each condition. `files` contains
each reported path in project-relative order, with `file`, `scope`
(`shared` or `profile`) and `condition` (`same`, `different`, `missing`, `tracked`,
`blocked` or `unchecked`). Scope describes profiles. An encrypted base row also
includes `linked` to indicate cross-worktree sharing. When available, `linkChange`
describes a local edit (`local`), a restore candidate (`incoming`), differing
edits on both sides (`conflict`), differing files with no previous match
(`unknown`), or an agreement to remember (`match`). A size difference can
establish `different` without enough budget to suggest a direction. Use
`--full` to check both copies. `missing` means the worktree copy is absent.
`blocked` means the path was unavailable or unsafe to compare. `unchecked`
means the size budget prevented comparison. Errors go to standard error.
Keep JSON output private. It includes filenames and the profile name.

### `repo-lib list`

List the current project's saved files in stable, project-relative order.
Use the same repeatable `--path` filter as `status` to narrow the listing.

```sh
npx @alexissliwak/repo-lib list
repo-lib list --path config/ --path .env
```

The listing omits the reserved marker and nested projects. Each path is written
once, at full length, on terminals and in redirected output. If either input or
output is redirected, text commands write plain lines. `status --json` keeps its JSON format. A command that
needs confirmation exits with an error when either stream is redirected.
If the output pipe closes, the command reports the write failure on stderr and
finishes any cleanup already in progress.

### Help and version

```sh
npx @alexissliwak/repo-lib --help
npx @alexissliwak/repo-lib --version
npx @alexissliwak/repo-lib whats-new
npx @alexissliwak/repo-lib push --help
npx @alexissliwak/repo-lib help status
```

Use `repo-lib <command> --help` or `repo-lib help <command>` for examples.
Press Esc in a terminal prompt to cancel the current operation.
`whats-new` shows this build's version, channel and release highlights offline.
`--version` prints just the version. Help, version, highlights and invalid-usage
responses load without initializing the terminal UI or project workflows.

## Safety behavior

- Git commands are invoked directly without a shell.
- Once a project is selected, Git operations use its worktree and `.git` entry
  explicitly. If that entry disappears during approval, the command stops
  before using an enclosing repository's index or fetching into it.
- Repository-local Git environment overrides (such as `GIT_DIR` and
  `GIT_INDEX_FILE`, including those inherited from hooks) are cleared so that
  the current project and its own index determine what is tracked. Transport
  and authentication environment variables and global Git configuration remain
  available; repository-local injected configuration is cleared.
- Copy targets are canonicalized and constrained to the configured roots.
- Symlinks and junctions are skipped rather than followed.
- Windows alternate data streams are rejected before payload copying. Select
  the ordinary file path; streams cannot be stored as independent payload files.
- Windows short-name aliases (such as `LONGFI~1.TXT`) are rejected when they
  resolve to a different full filename, including in ancestor directories.
  Use full names so tracked-file, metadata, and project boundaries stay intact.
- Native copies and metadata replacements use temporary sibling files. If replacement fails,
  the original file is retained; repo-lib never deletes it to retry a rename.
  If staging cleanup also fails, the error identifies the temporary path where
  private data may remain. This recovery detail is retained after cancellation;
  completed replacements still remain in place.
- Payload copy plans record file identity, size, permissions, and modification
  timestamps for both sides. The same snapshot determines whether a destination
  needs overwrite approval. Files with different sizes need no content reads
  during comparison. After confirmation, all planned files are rechecked
  before copying. Each copy is checked again before staging and before replacement.
  Detected edits, replacements, deletions, or newly appeared destinations stop
  the command and preserve that destination; earlier completed changes remain.
  Stop other writers and retry so any overwrite approval uses the current files.
- Temporary filenames have bounded length so long payload names remain usable.
- Before copying, `add`, `push`, `pull`, and `restore` recheck the planned paths against
  the current Git index. If a file or its ancestor became tracked during planning
  or approval, synchronization stops before any payload copy. Completed
  registration, Git updates, and pruning remain in place.
- After approval, the entire copy plan rechecks both worktree and library paths
  for links and nested Git projects before copying any payload. Each copy also
  checks for nested Git projects below its source and destination project roots
  before and after staging.
  A newly detected child project stops the copy and preserves that destination.
- Planning rechecks source and destination boundaries before comparing contents,
  including files that would otherwise be left untouched as identical.
- The mapped library project and its ancestors are rechecked against the
  configured library root after interactive choices, before registration and
  pruning, and before each payload copy. A newly detected Git repository stops
  synchronization; completed earlier changes remain.
- Remote markers must be regular files containing one non-empty URL line;
  invalid UTF-8, extra lines, and special files are rejected before use.
  Spaces in a local fetch URL are significant and are preserved, including a
  leading space before a dash. Remote names beginning with a dash are also
  supported and passed to Git as names. Valid surrounding Unicode spaces in
  remote and branch names are preserved.
  Configured Git fetch URLs are validated before remote selection; embedded line
  breaks cannot become separate remote choices or silently change the saved URL.
  Both the CLI and desktop app refuse to create a marker from an address
  that hides credentials or parameters. Update the remote in Git, configure
  a credential helper or SSH agent and retry. Existing markers stay unchanged.
- New library roots and new private file copies use owner-only permissions on
  POSIX. Replacements cannot widen the destination mode. Initialization retains
  the permissions of an existing empty library directory. Windows access is
  governed by filesystem ACLs.
- Exact tracked payload files are eligible for cleanup on `push` and `pull`.
  Conflicting library directories are preserved and block synchronization.
- `remote-repo.txt` is metadata only and is never copied into a worktree.
- New ignored files are copied only when selected with `add`, either directly
  or through a selected directory.

Ctrl-C cancels prompts, including transitions between prompts, and requests
cancellation during work. Git project reads,
pull preflight, fetch, and merge receive the cancellation signal, with checkpoints
between operations. Started parallel reads finish closing before failure returns.
File comparisons check cancellation between bounded reads and close both files
before returning. Each initial read buffer holds at most 64 KiB. For smaller
files it holds the file size plus one byte to check for end of file. After a
matching first block, comparisons use larger blocks for payloads over 128 KiB,
capped at 1 MiB per file.
Matching partial final blocks already establish EOF; comparisons do not issue
another redundant read of each file.
Payload planning checks metadata for up to 48 paths at once. It compares up to
four file pairs concurrently, using up to eight file handles. Started checks
finish before an error is returned
or an overwrite prompt is shown. Preview order stays stable, and payload copying
remains sequential with the same state and boundary rechecks.
Directory scans
check cancellation between entries and after directory reads, including during
initialization; an active filesystem call finishes before cancellation is handled.
Remote discovery also receives cancellation and waits for started Git processes
to close before returning an error or allowing initialization cleanup.
Other filesystem work
stops at a safe checkpoint. Pruning
checks cancellation between tracked entries and before starting each removal;
an in-progress removal finishes before cancellation is reported. Completed
Git updates, worktree copies and plaintext writes remain in place. If the
library commit fails after a restore, check the listed files in the worktree
before retrying. Encrypted library changes publish together per transaction. Earlier commits, such as
project registration, survive a later failure. Avoid external Git or filesystem
changes while syncing.
File-state checks reduce accidental overwrites during prompts and staging, but
cannot lock out another process in the final interval before filesystem replacement.
They do not guarantee recovery from power loss or failing storage.

`add`, `push`, and `pull` report skipped payload paths and reasons, showing up to
ten entries plus a count of any remaining omissions. Routine reserved metadata
exclusions are silent.

Keep a secret manager, access controls and separate Git backups. Library
encryption covers only the encrypted copy.

## Exit codes

| Code | Meaning |
| ---: | --- |
| `0` | Command succeeded, including a safe no-op. |
| `1` | Operational failure, such as a Git, filesystem, or configuration error. |
| `2` | Invalid command-line usage. |
| `3` | `status --check` found a difference or incomplete check. |
| `130` | The user cancelled an interactive operation. |

Git failures use exit code `1`. The error message includes Git’s status
and a recovery step. Repo Lib omits raw Git output because it can contain
credentials or private paths.

## Development

Use Git, Node.js **22.13 or newer** and the pnpm version pinned in
`package.json`. Run these commands in
Bash with Corepack available, or use the pinned pnpm directly.

```sh
git clone https://github.com/AlexisSliwak/repo-lib.git
cd repo-lib
corepack enable
pnpm install --frozen-lockfile
pnpm desktop
```

The first launch downloads Electron and opens **Project library** or the setup
screen. The app reads your real configuration. For a disposable project and
profile, use `pnpm run desktop:test` instead. To try the CLI built from this
checkout, run `pnpm run build` followed by `node dist/cli.js --help`.

### Checks

Run `pnpm run check` from the repository root for the main checks. The tests
include concurrent writers, crash recovery, private sharing and model conformance.
For the full [protocol checks](verification/vault-protocol.md), run
`bash verification/check.sh` with Node.js and Z3. CI runs this on Linux.

| Command | What it checks |
| --- | --- |
| `pnpm run format:check` | Oxfmt formatting for source, desktop assets, scripts, tests and project configuration |
| `pnpm run lint` | Oxlint correctness rules, with warnings treated as failures |
| `pnpm run typecheck` | TypeScript for the CLI, core, tests and desktop |
| `pnpm test` | Workflows, Git, filesystem boundaries, terminal UI and packaging |
| `pnpm run coverage` | Core code, with 90% minimum lines, functions and statements and 85% branches |
| `pnpm run build` | Clean CLI compilation into `dist/` |
| `pnpm run pack:verify` | Contents and behavior of the installed npm archive |
| `pnpm run desktop:build` | Desktop compilation and staging into `desktop-out/app/` |

Use `pnpm run format` to apply formatting locally. Run focused tests with
`pnpm test tests/desktop-package.test.mjs tests/package-allowlist.test.ts`.

Tests use isolated real Git repositories and local bare remotes; they do not
need network access. Test setup and package smoke checks clear inherited Git
repository overrides and disable personal/system Git configuration and templates.
Tests can explicitly inject synthetic settings when exercising configuration behavior.
Directory-link checks use junctions on Windows and symlinks on POSIX. Fixture
creation failures fail the tests instead of silently bypassing safety assertions.

`pnpm run desktop:test` exercises the real Electron window with a temporary Git
project, config and user profile. It requires a graphical session, or a virtual
display on Linux (`xvfb-run -a pnpm run desktop:test`). Native file pickers are supplied with fixture paths during
this check. It exercises clone and remote switching against local bare repositories,
review preferences across reload, partial approval of private-file changes,
current and incoming Git revisions, and profile switching with shared files.
It also tests both update channels with a simulated GitHub feed, consent,
download cancellation, incompatible updates, redacted logs, remote retry,
a backup round trip and reopening the project in a second Electron process.
It forcibly stops one isolated renderer to test form recovery and
checks both retention and confirmed deletion of synthetic desktop data. A separate multi-project fixture
checks the minimum window size, local comparisons, pins, search, theme
persistence, stale previews and file selection after the Git index, profile
scope or worktree changes. The workspace fixture switches between identically
named projects and checks that pins, search results and approvals stay separate.

Package verification installs the tarball once in a temporary project with the
same pnpm pin, then exercises command help, workspace listing, JSON status,
release highlights, listing, profiles, skipped-file output
and rejection of redirected backup prompts there.
It may need registry access. The failure-cleanup test disables Corepack downloads.
On Windows, verification invokes the active pnpm launcher or Corepack directly
so shell expansion cannot change filenames. Without either launcher, run the
documented `pnpm run pack:verify` command or install Corepack; invoking the script
directly does not fall back to `cmd.exe`.

Security overrides for transitive dependencies live in `pnpm-workspace.yaml`.
The Nano ID 3 override keeps the development toolchain on a patched release for
[GHSA-2v37-7h3g-55p8](https://github.com/advisories/GHSA-2v37-7h3g-55p8).

### Continuous integration and builds

[CI](https://github.com/AlexisSliwak/repo-lib/actions/workflows/ci.yml)
checks pull requests, pushes to `main` and manual runs on Windows and Ubuntu
with Node.js 22 and 24. Each job also exercises the Electron window. Ubuntu
on Node.js 24 runs `pnpm audit --audit-level high` to catch high and critical
dependency advisories. After all four checks pass, six native packaging jobs
build x64 and arm64 on Windows, macOS and Linux. Each compares the packaged
code with a fresh staging directory and exercises the desktop workflow.
Windows CI runs Setup in a temporary directory, compares the installed files
and uninstalls the app. macOS CI expands the package, checks the app signature
and architecture, and launches the bundled executable with a disposable profile.
Linux CI checks both package formats, the launcher and the installed files.
Before upload, each job passes its portable archive through the updater offline,
verifies the installed resources, simulates a failed startup, checks rollback
and runs the replacement at the original path. A changed download must fail
verification before launch.

For a development build, open a successful `main` run and download the artifact
for your platform. Artifacts expire after seven days. The Linux x64 artifact
also contains the verified CLI package. Extract the outer artifact and run
`sha256sum -c SHA256SUMS` or `shasum -a 256 -c SHA256SUMS` in its directory.
Check that every file reports `OK`. Ordinary CI runs never publish releases.

The Linux packages install to `/opt/repo-lib`. They include Electron's root-owned
setuid `chrome-sandbox` helper for hosts that restrict user namespaces. The
portable archive keeps the helper unprivileged. If the app reports a sandbox error,
follow [Chromium's Linux sandbox guidance](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)
for your system. CI loads an AppArmor profile for the exact Electron test
executable on each temporary Ubuntu runner. It leaves the system-wide setting
and the portable application's files unchanged.

To reproduce a native package in a graphical session, run the following from
the repository root. The first package build may download the Electron runtime.

```sh
pnpm run desktop:package
pnpm run desktop:test:packaged
```

The output is under `desktop-out/releases/`. To build the installers, updater
archive and checksums for the host, run the following in Bash after the steps
above. It requires a fresh `delivery/` path. Windows uses Inno Setup 6.3+ and
7-Zip, macOS uses `pkgbuild` and `pkgutil`, and Ubuntu uses `dpkg-deb`, `rpm`,
`rpm2cpio`, `cpio` and `desktop-file-utils`. Linux x64 also verifies and
exports the CLI package.

```sh
bash scripts/archive-desktop.sh "$(node -p process.platform)" "$(node -p process.arch)"
```

For an unpacked build, you can also specify a platform
and architecture, for example `pnpm run desktop:package win32 x64`. The smoke
test uses the host platform and architecture. Keep build products, audit
reports, private files and local configuration out of Git.

### Source layout

- `desktop/main.ts` owns the native window, file dialogs and IPC.
  `desktop/preload.cts` exposes the desktop API to a sandboxed renderer.
  `desktop/operations.ts` coordinates workflow prompts, previews and cancellation.
  `desktop/renderer.ts` connects navigation to the file and project lists in
  `desktop/catalog.ts`, workspace selection and keyboard search in `desktop/switcher.ts` and private
  comparisons and approvals in `desktop/review.ts`. `desktop/profile-controls.ts`
  manages profile choices and `desktop/activity.ts` shows session results.
  `desktop/services.ts` connects local preferences, diagnostics and help to the
  renderer. `desktop/updater.ts` manages checks and offers. `desktop/installer.ts`
  verifies and stages downloads. `desktop/replacement.ts` checks the running
  app and prepares the swap. `desktop/update-handoff.ts` starts
  `desktop/update-worker.ts` to finish after an approved quit and restore the
  previous version if startup fails.
  `scripts/stage-desktop.mjs` lists the runtime files included in desktop builds.

- `src/cli.tsx` dispatches commands. The CLI and desktop share workspace,
  project and profile request types in `src/core/requests.ts`. Both use
  `src/core/diff.ts` for bounded comparisons. `src/ui/` renders prompts and
  writes line output for listings, status (`src/ui/status.ts`), workspace switches, archive and unarchive
  commands, and redirected streams.
- `src/core/workflows.ts` owns command decisions through `WorkflowUi`.
- `src/core/config.ts` validates the workspace list and saves changes to the active pair.
- `src/core/backups.ts` verifies and transfers workspace snapshots.
- `src/core/vault-*.ts` handles protected credentials, encryption, per-worktree
  views, transaction boundaries and storage. See [the protocol](verification/vault-protocol.md).
- `src/core/profiles.ts` resolves shared and profile-specific files.
  `src/core/profile-files.ts` checks snapshots and recovers interrupted switches.
- `src/core/git.ts` owns Git subprocesses and parsing, including tracked and
  non-ignored untracked file discovery.
- `src/core/concurrency.ts` bounds asynchronous discovery work, preserves result
  order, and drains started operations after failure or cancellation, including
  parallel Git inspections and file comparisons.
- `src/core/projects.ts` owns project mapping and registered/indexed boundaries.
  Sync planning reads the boundaries after registration or local-only approval.
  Remote restore also reads registered children after fetching, before merging,
  and reads the updated Git index before planning private-file changes.
- `src/core/remote-url.ts` shares URL validation between Git discovery and markers.
- `src/core/path-policy.ts` owns pure containment, portable path conversion, and
  lossless UTF-8 decoding, plus shared metadata and Windows stream rules. Payload
  sorting shares UTF-8 byte order and encodes each path once per sort.
  Traversal, selection, pruning, and bulk discovery reuse the boundary matcher
  within a scan. The workflows recheck project ownership after approval and
  inspect filesystem boundaries before applying changes.
  Filesystem safety does not depend
  on configuration loading, project discovery, or Git execution.
- `src/core/filesystem.ts` owns payload traversal, path checks, and cleanup;
  `src/core/atomic-file.ts` owns replacement for payload, config, and markers.
- Tests use disposable sandboxes in `tests/helpers.ts` and shared project and
  sync-command fixtures in `tests/workflow-fixture.ts`. `tests/setup.ts` establishes
  their isolated Git environment. Build and package checks live in `scripts/`.

## Publishing

### Nightly prereleases

[Nightly](https://github.com/AlexisSliwak/repo-lib/actions/workflows/nightly.yml)
checks `main` at minutes 17 and 47 of every hour UTC. GitHub may delay a scheduled
run. A new commit is eligible when it has no published build and at least six
hours have passed since the last nightly publication.

To publish unreleased changes sooner, open **Actions → Nightly → Run workflow**
on `main` and check **Force nightly now**. The equivalent GitHub CLI command is

```sh
gh workflow run nightly.yml --ref main -f force=true
```

The checkbox defaults to off. It skips only the six-hour wait for that run.
The current commit must still be unreleased and pass the complete build and
upload checks. The next six-hour interval starts at publication. Set the
repository Actions variable `PAUSE_NIGHTLY` to `true` to pause all nightly runs,
including forced runs.

The workflow stamps `<version>-nightly-<UTC date and time>-g<short commit>`
into disposable build checkouts and reuses the full CI matrix. Only the final
publication job can write releases. It checks the current `main` revision,
verifies the eight installers, six updater archives and CLI, uploads a draft,
and compares all 16 file sizes and SHA-256 digests with GitHub before publishing
a prerelease.
The stable **Latest** link and npm stay unchanged. If publication stops after an
upload, inspect the draft and run logs before retrying. Keep
[the nightly notes](docs/nightly.md) current for the next set of downloads.

### Stable GitHub releases

1. Set an unused stable version in `package.json` and let [CI](https://github.com/AlexisSliwak/repo-lib/actions/workflows/ci.yml)
   finish on `main`. Copy the numeric run ID from the end of the run URL.
2. Open [Draft release](https://github.com/AlexisSliwak/repo-lib/actions/workflows/release.yml),
   choose **Run workflow** on `main` and enter that ID. The workflow accepts only
   successful CI builds of the same commit from this repository. If the artifacts
   have expired, run CI again. It verifies all eight installers, six updater
   archives and the CLI package before creating a draft for `v<version>` with
   a combined `SHA256SUMS`.
3. Review the draft's target, 16 assets, checksums and installer links. Include
   the signing limitations and any compatibility changes. Select **Publish release**
   when ready. This leaves npm unchanged.

### npm

Publish the CLI to npm separately, only when intended.

1. Check the registry version and confirm the publishing account has access.
   Choose an unused release version in `package.json` before building.

   ```sh
   pnpm view @alexissliwak/repo-lib name version
   ```

2. Run the complete verification suite and export the verified tarball to a
   new path. The verifier refuses to replace an existing archive.

   ```sh
   pnpm install --frozen-lockfile
   pnpm run check
   pnpm run pack:verify --output repo-lib-cli.tgz
   tar -tzf repo-lib-cli.tgz
   ```

3. After inspecting the archive, publish that exact file when ready.

   ```sh
   pnpm publish ./repo-lib-cli.tgz --access public
   ```

The npm package should contain only compiled output, this README, the license,
and package metadata.
Package verification requires exact root document names: automatically included
variants such as `README.md.private` or `LICENSE.private` fail the check.

## License

[MIT](LICENSE)
