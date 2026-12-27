# Changelog

All notable changes to `@baylarsadigov/omp-undo-redo` are recorded here, one sentence each. Causes and details are in the pull requests or commits; the longer entries written up to 1.8.1 are in [that version's changelog](https://github.com/Baylar55/omp-undo-redo/blob/v1.8.1/CHANGELOG.md).

## [Unreleased]

**Downgrade-safe.** Rolling back to 1.8.1 is safe: this release stores history and snapshots in the same format and places, and 1.8.1 again moves any snapshots that 1.6.4 or earlier left in a repository.

### Changed

- Undo and redo usually run one `git diff-tree` fewer.
- Sending an aborted prompt again no longer re-hashes the whole workspace.
- The startup check for abandoned snapshot stores no longer runs a git process for each store used in the last 24 hours.
- Help links in messages open the troubleshooting guide of the installed version instead of the one on `main`.
- With `OMP_UNDO_REDO_DEBUG=1`, `debug.log` also names the error behind a snapshot, a conversation move, a store setup, a history load or save, or a background cleanup that failed.

### Fixed

- `/undo` left the edits of a `/retry` (or of any run the agent started without a prompt) in place, yet reported success; such a run is now a turn of its own.
- After a prompt sent while `/undo` or `/redo` was still writing files, a later `/undo` could bring undone edits back and leave the turn before it impossible to undo; the prompt now waits for the command.
- After `/new` or `/resume` cut off a running turn, the next prompt's edits were missing from the undo history, and until that prompt `/undo` and `/redo` only said the turn was still being finalized.
- After `/new` or `/resume` cut off a running turn, `/undo` could also revert your own edits, made between aborting the next prompt and sending it again.
- `/undo` could revert your own edits and delete files you had created, if you made them after aborting a prompt whose first snapshot was still running and then sent it again.
- After `/move`, `/wt` or `!cd`, `/undo` and `/redo` changed files in the folder you had left and kept the agent's edits in the new one, yet reported success.
- `/undo` could report restored files while leaving a turn's edits in place, if the prompt was started twice during its snapshot or the turn's start hung on git for over 30 s.
- A turn whose start hung on git for over 30 s could be missing from the undo history, or in it twice.
- A session idle for over 24 hours could lose its reusable snapshot index, which made its next snapshot slow in a large repository.
- `/undo` and `/redo` could freeze for up to 25 s after a turn; they now wait at most 3 s and otherwise say the turn is still being finalized.
- `/undo` and `/redo` could report success while a file they should have deleted was still there, usually on Windows because another program had it open.
- Linux/macOS: `/undo` could delete an ignored file such as `.env` if Git was killed while checking the ignore rules.
- `/undo` deleted a nested Git repository's files if the turn had removed its `.git`; files in a folder that was a nested repository before or after the turn are now left as they are.
- `/undo` deleted a file the turn had moved out of a nested Git repository; it now stays where the turn put it, and the result names it.
- Undoing a turn that replaced a folder with a symlink, or redoing one that replaced a symlink with a folder, was refused.
- A Git error during `/undo` or `/redo` could be reported as "Worktree changed" on a clean worktree.
- Linux/macOS: a git command stopped by a timeout left its child processes running.
- Two OMP processes could clean up the same snapshot store at the same time, after which an aggressive prune of your repository could break a checkpoint.
- A long-running OMP process stopped expiring snapshots after its first minutes; it now repeats the sweep every 12 hours, or more often when the retention is shorter than two days.
- A clock that had run ahead kept a session's snapshots past the promised retention.
- A lock file left by a killed Git, or by the extension's own 1-second cleanup timeout, could keep a session's snapshots past the promised retention.
- One damaged snapshot, for example after a power cut, stopped every snapshot in its store from expiring and the store from shrinking.
- Windows: a briefly locked file could leave a crashed turn's snapshots in the store.
- An older version could overwrite history written by a newer one; from this release on, history in a newer format is left untouched.
- A tampered history file could change other sessions' snapshots.
- Custom `gitRunnerFactory`: a failed restore was not rolled back when the runner had no `cwd`.
- A failed `/undo` or `/redo` could lose your own later edits to the turn's files; they are now put back, and if that is not possible the message names a folder with copies.
- In a partial clone with a sparse checkout, the first snapshot downloaded every file outside the checkout into the snapshot store, and offline `/undo` could not restore files.
- In a sparse checkout, one new file outside the checked-out folders turned file undo off for the turn, and `/undo` left a turn's edits to tracked files there in place, yet reported success.
- Quitting right after a turn, or while a background job kept it open, lost its file undo: after a restart `/undo` moved only the conversation back; quitting now waits up to 1 s to save such a turn.
- Using a session in another linked worktree, by `/wt` or by resuming it there, erased the undo history of the first one; each now keeps its own.
- With `GIT_DIFF_OPTS` set in the environment, `/undo` and `/redo` could fail or report a conflict that was not there.
- Linux/macOS: `/undo` and `/redo` made a private file they rewrote, such as a key with mode `0600`, readable by other users; it now keeps its permissions (a deleted file that is created again [still gets the default ones](./README.md#what-gets-stored-and-what-isnt-restored)).
- With `OMP_UNDO_REDO_RETENTION_DAYS` under `1`, the snapshots of a closed session were still kept for 24 hours; they now expire as set, after 30 minutes at the earliest.
- Windows: a session file locked for a moment at startup, for example by an antivirus scan, stopped the undo history from being saved for the whole session.
- Windows: `/undo` and `/redo` failed for a turn that changed only the letter case of a big folder's name (hundreds of files).
- The README said edits made after the turn are safe from `/undo`, but not that a turn [can outlast the agent's reply](./README.md#usage), for example while background jobs or subagents run.

### Removed

- **Breaking:** Node.js 22 or newer is required, so a Pi still on Node 20 should stay on 1.8.x (OMP runs extensions under Bun and is not affected).
- **Breaking:** the deprecated `readRetentionDays` and `resolveBackend` exports are gone; the default export and the `OmpUndoRedoDependencies` type are unchanged.
- **Breaking:** the package-root `index.js` is gone, so a settings entry that names `omp-undo-redo/index.js` must name the package folder or `dist/index.js` instead.
- **Breaking:** snapshots that 1.6.4 and earlier left in a repository are no longer moved out of it, and `git push --mirror` exports them until you [move them with 1.8.1 or delete them](./docs/troubleshooting.md#deleting-snapshots-old-versions-left-in-a-repository).
- **Breaking:** history files from 1.6.4 and earlier that 1.6.5 to 1.8.x never loaded are no longer read, so `/undo` in those sessions moves the conversation but cannot restore their earlier file changes.

## [1.8.1] - 2026-11-21

### Changed

- Added a build-time check that `/undo` and `/redo` handle every navigation result.
- Restore runs `git diff-tree` once instead of up to four times.

### Fixed

- An empty `OMP_UNDO_REDO_RUNTIME_DIR` left the working directory out of file history and created `<pid>/` folders in it, which you must delete by hand.
- An empty `OMP_UNDO_REDO_STORE_DIR` hid a set `OMP_UNDO_REDO_BLOB_DIR`.
- An older version running next to this one lost its recent undo history.
- Windows/macOS: undo/redo could delete a file that an upper-case `.GITIGNORE` ignored.
- Undo/redo of a rename could overwrite or move your later edit without reporting a conflict.
- Git 2.25: undo/redo listed the store's own folders as unreadable when the store was inside the worktree.
- OMP 18.20+: a session moved to a new id lost its file undo.
- An invalid commit date or an empty commit identity in the `GIT_AUTHOR_*`/`GIT_COMMITTER_*` variables made every snapshot fail.
- File undo/redo was broken on Git 2.25–2.27; the README now states Git 2.25 as the minimum.
- Snapshot stores created with `init.defaultRefFormat=reftable` were never cleaned up; new stores no longer use reftable, and existing ones are kept as they are.
- A branch naming a missing commit was treated as a branch without commits, so the turn failed with a generic snapshot error.
- An exported `GIT_LITERAL_PATHSPECS=1` made every snapshot fail.
- A live process's runtime directory was deleted after 24 h by a process in another PID namespace with the same hostname, such as a second WSL distribution or container.
- Non-Git folders: a file named like a built-in ignored folder (`build`, `dist`) was never snapshotted; to keep such a file out, list it in a `.gitignore`.
- In Pi, edits made by an automatic retry or compaction resume could not be undone.
- In Pi, `/new`, `/resume` and fork kept the left session's redo.
- `/undo` or `/redo` typed while the agent was working could report "busy" after the run ended.
- Undoing the first turn of an empty session restored the files but left the conversation in place.
- A folder Git could not open was silently left out of the snapshot and undo reported full success; undo now leaves such a folder as it is and names it.
- A restore that failed partway gave you nothing to restore the files from; it now names the snapshot store and hashes that the [manual steps](./docs/troubleshooting.md#restoring-files-after-an-interrupted-undo-or-redo) need.
- A restore that failed before writing anything still rolled back, reverting your own deletes and truncations.
- Snapshots in a workspace without commits re-checked every captured file against the ignore rules.
- Git repositories whose path held `;` (Windows) or `:` (Linux/macOS) got no snapshots.
- Undoing a turn that changed a `.gitattributes` restored files with the wrong line endings, and `/redo` then always conflicted.
- `/undo` after a `!command` run during a turn hung for 30 s and destroyed its own redo.
- Eviction could delete a store whose workspace was missing only on this machine; see how to [recover one](./docs/troubleshooting.md#recovering-a-store-set-aside-by-eviction) and how to [remove a retired machine's store](./docs/troubleshooting.md#snapshot-stores-of-another-machine).
- `/undo` right after a run ended could undo the turn before it.
- A message typed while the agent was working made the edits before it impossible to undo.
- In OMP, edits made by an automatic retry or continuation could not be undone.
- `/undo` could rewrite an identical block elsewhere in a file and report it restored.
- Retention deleted the history of a session whose process was suspended for more than a day.
- Windows/macOS: a pid reused after a reboot kept a dead process's snapshots and runtime directory.
- Every turn made about 19 blocking `realpathSync` calls, which could stall the agent on a slow network home directory.
- Linux/macOS: a worktree whose name ends in a space resolved to the trimmed path.
- A failed undo or redo gave no next step; the notice now says how to log the cause.

### Documentation

- `SECURITY.md` no longer implies Git-mode snapshot objects are `0600`.

## [1.8.0] - 2026-10-22

### Changed

- `npm run smoke:package` now tests the packed tarball and replaces `npm run pack:check`.
- Source reorganized into layers, with no change in behavior.
- Recovery steps, debug logging and internals moved from the README to `docs/`, which now ships in the package.
- OMP 18.3.2 or later is now required (was 16.5.2).
- Rolling back to 1.7.0 is safe, except that a session where undo or redo moved past a turn with a removed snapshot (`checkpoint_removed`) has no file undo until you upgrade again.

### Fixed

- Sessions started in a subfolder kept snapshotting files that had become ignored, and every reused snapshot paid a full ignore scan.
- Store gc held the whole list of pinned objects in memory.
- Legacy snapshot migration held the whole object list in memory.
- Snapshots in a repository with no commits held the whole index listing in memory.
- Seeding a snapshot index held the whole index listing in memory.
- The runtime sweep could delete a live process's fresh runtime directory.
- A non-Git session in a shared temp directory (`/tmp`, `/var/tmp`, `C:\Windows\Temp`) snapshotted other programs' and users' files; it now gets no file undo.
- A failed restore rolled back nothing when a changed path started with `"`.
- A global `core.hooksPath` or init template could stop every snapshot.
- Windows: a save could fail while another process read the file.
- A turn whose snapshot had been removed from the store blocked `/undo` for good; undo and redo now move past it without restoring its files (`checkpoint_removed`).
- `/undo` after `/new` or `/resume` could revert another session's edits.
- Losing file protection mid-session went unannounced; it now warns once per session for each cause.
- A stale `packed-refs.lock` stopped every snapshot ref deletion for good, so the store grew without limit.
- With `init.defaultObjectFormat=sha256`, a SHA-1 repository never got file undo.
- Undo deleted a pre-existing ignored file that the turn force-added; undo now leaves every ignored file the turn force-added on disk.
- Undo deleted an excluded file when the turn edited `info/exclude` or the global excludes file.
- A Git failure in a repository subfolder snapshotted it as a non-Git workspace, ignored files such as `secret.env` included.
- A turn missing from the undo history made `/undo` rewind two turns.
- A snapshot store inside the repository was itself snapshotted, and `/undo` deleted its objects.
- `/undo` could delete files outside the worktree through a Windows junction; it now [refuses to write through links](./docs/troubleshooting.md#undo-or-redo-refused-files-under-a-symlink-or-junction).
- A history file written by a newer version was refused whole when one checkpoint had an unknown reason.
- The startup sweep of `runtime/` could delete a directory that was not a runtime directory.
- Startup deleted whatever already sat at `runtime/<pid>/`; a directory without a marker, which 1.7.0 and earlier could leave, is now [yours to delete](./docs/troubleshooting.md#a-runtimepid-directory-without-runtimejson).
- Containers sharing `~/.omp` could delete each other's live `runtime/<pid>/`.
- A session left with `/new`, `/resume`, fork or handoff kept its snapshot index on disk until the process exited.
- The README said checkpoint owners on another machine were kept forever, but since 1.6.6 they are removed after 7 days without a refresh.
- `SECURITY.md` overstated four guarantees, about Git LFS content, test coverage and temporary patch files.

## [1.7.0] - 2026-10-12

### Added

- `OMP_UNDO_REDO_DEBUG=1` logs every git command to `<storeRoot>/debug.log`.

### Fixed

- A refused undo/redo said "Worktree changed" without naming the conflicting files.
- A Git repository whose snapshot store could not be set up got the error message meant for non-Git workspaces.
- `/undo` reverted files someone else edited during the turn without saying so; undo and redo now name the files they restored.
- Undo and redo rewrote line endings under `core.autocrlf=true`, Git for Windows' default.
- Several OMP processes starting at once on a new workspace left all but one without file undo for the whole session.
- Windows: several OMP processes starting at once on a new non-Git workspace could still leave one without file undo.
- The README said Git LFS content never reached the repository's `.git`, but snapshots write LFS-tracked files to the repository's LFS storage.
- A failed undo/redo emptied a Git LFS file whose object was missing.
- An undo or redo cut short by a killed process left undo history stuck; the next session load now settles it.
- A process running longer than 24 h lost its runtime action state when another OMP process started.

### Security

- An exported `GIT_DIR` or `GIT_WORK_TREE` decided what was snapshotted and restored; both are now ignored.

### Removed

- Startup no longer deletes the store that 1.5.x and earlier kept, which holds plaintext copies of workspace files, so [delete it by hand](./docs/troubleshooting.md#deleting-the-old-blob-store); the `purgeLegacyBlobStore` export is gone too.

## [1.6.6] - 2026-10-10

### Fixed

- Four different checkpoint failures shared one message.
- Checkpoint owner leases from another host ID, hostname or boot were kept forever, along with their snapshots; they are now removed after 7 days without a refresh.
- Every 20 captures rewrote the whole snapshot store.
- A non-Git session in a home directory, drive root or temp directory snapshotted all of it; it now gets no file undo.
- The first turn after `/new`, `/resume`, fork or handoff was recorded twice.
- A finished subagent broke the main session's undo state.
- Snapshot contents orphaned in a pack were never deleted when their gc was missed.
- Windows: one locked file switched off file undo; such a file is now left as it is and named.
- An aggressive prune in the repository could break Git-mode checkpoints ([#104](https://github.com/Baylar55/omp-undo-redo/issues/104)).
- Shutdown overran OMP's 2 s limit and skipped its cleanup.
- The first snapshot of every process and session re-hashed every tracked file.
- Snapshots wrote files into the repository's `.git` when it enables `core.splitIndex`.
- `OMP_UNDO_REDO_RETENTION_DAYS=0.5` kept history forever; fractions of a day now work.
- A store or runtime root set through an environment variable had its permissions changed to `0700`.
- `core.safecrlf=true` switched off file undo.
- Every undo and redo held both snapshots' full file listings in memory.
- A session left with `/new`, `/resume`, fork or handoff kept its runtime action state until the process exited.

### Security

- Windows, Node hosts: a `taskkill.exe` or `git.exe` in the workspace could run instead of the real one.

## [1.6.5] - 2026-10-05

**Not downgrade-safe.** 1.6.4 and earlier cannot read a history file that 1.6.5 or later has loaded or saved, nor find the Git-mode snapshots 1.6.5 moves out of the repository. After a rollback those sessions resume without file undo; files in the worktree are not touched.

### Fixed

- A snapshot store whose `git gc` never finished leaked a temp pack per attempt and never deleted expired snapshots ([#101](https://github.com/Baylar55/omp-undo-redo/issues/101), reported by @HellCatVN).
- Every turn spawned three git processes it did not need.
- Windows: every git call started two processes.
- A turn that moved HEAD (commit, checkout, reset) cost two full worktree re-hashes.
- Every untracked file was re-hashed on each reused-index snapshot in a repository with commits.
- Startup could run one full `git gc` per snapshot store at the same time.
- A large workspace could stay without file checkpoints indefinitely.
- `agent_end` could hit OMP's 30 s handler timeout.
- Sessions left via `/new`, `/resume`, fork or handoff stayed active, and so never expired, while the process ran.
- A snapshot store left half-initialized by a crash or a held `config.lock` was never repaired.
- A long session saved a history file too large to load, silently losing it on resume; the oldest checkpoints are now dropped first to stay under 4 MiB.
- A history file that could not be parsed never expired.
- Snapshots without a history file never expired.
- `git gc --prune=now` could delete another process's in-flight objects in a non-Git workspace's store.
- The retention sweep could delete a history that was just saved.
- A turn still being recorded after a `/new` or `/resume` was recorded in the wrong session.
- All-refs operations such as `git push --mirror` exported Git-mode snapshots, which now live in a store outside the repository.
- Snapshots of non-Git workspaces (`.env`, keys) outlived the retention window.
- A failed restore could leave files deleted.
- Two overlapping turns could share one index file, so undo could restore a wrong baseline and still report success.

## [1.6.4] - 2026-09-28

### Fixed

- A slow snapshot could include the turn's own edits, so `/undo` reported success without reverting them.
- Undo deleted pre-existing ignored files that the turn had stopped ignoring.
- Windows: git timeouts did nothing, so a hung git blocked `/undo` and `/redo` forever.
- Eviction deleted live history for workspaces whose path contains `#` or `;`.
- `/undo` issued while the agent was working could undo the previous turn instead of the current one.
- Undo to a user or custom message hung for 30 s and destroyed its own redo.
- Windows: file undo failed in a Git repository whose path exceeded about 79 characters; the limit is now about 164, or 131 for undo after a restart.
- Undo claimed to restore changes inside submodules and nested repositories; it now names them as not restored.

## [1.6.3] - 2026-09-22

### Fixed

- One turn without a file snapshot destroyed the whole session's file history.

### Performance

- Snapshots in a workspace without commits, which includes every non-Git one, no longer re-hash all files twice per turn.

## [1.6.2] - 2026-09-08

### Fixed

- `git gc --prune=now` ran against your own repository.
- Git diff settings such as `diff.noprefix` or `diff.external` made every `/undo` fail.
- A failed restore was blamed on worktree changes when there were none.
- One hung git process disabled snapshots, `/undo` and `/redo` until a restart; every git command now has a time limit.
- A restore killed by its deadline could be reported as applied.
- A turn started while the previous turn's snapshot was still running was not recorded, so one `/undo` reverted two turns of file changes.
- Restores from a subdirectory only restored that subdirectory.
- A session in a linked worktree could run git in the main worktree.

### Changed

- Node.js 20 is supported again.

### Security

- Other users on a shared Linux/macOS host could read the snapshot store; it is now created owner-only, but one made by an earlier version [must be recreated](./docs/troubleshooting.md#a-snapshot-store-created-with-permissive-file-modes).

## [1.6.1] - 2026-09-07

### Fixed

- Starting the agent in a subdirectory of a Git repository sent its undo history to a path that does not exist.
- A history file with an invalid checkpoint reason such as `toString` passed validation.

### Changed

- Each turn starts two fewer git processes.
- **Breaking:** Node.js 22 or newer is required (reverted in 1.6.2, which should be used instead).
- Internal cleanup with no behavior change.

## [1.6.0] - 2026-09-05

### Changed

- **Breaking:** Git now takes all snapshots, in a private repository under `<storeRoot>/repos/` for non-Git workspaces, and the custom blob store is gone.
- **Breaking:** `OMP_UNDO_REDO_PRIVATE_GIT` is gone, so `OMP_UNDO_REDO_PRIVATE_GIT=0` no longer selects the blob store.
- **Breaking:** `OMP_UNDO_REDO_MAX_STORE_MB` is gone; age (`OMP_UNDO_REDO_RETENTION_DAYS`, default 2 days) is the only storage limit.
- **Breaking:** without a `git` executable, `/undo` and `/redo` move only the conversation and no longer restore files.
- **Breaking:** the 16 MiB per-file limit is gone, so non-ignored files of any size are captured.
- `OMP_UNDO_REDO_BLOB_DIR` is renamed to `OMP_UNDO_REDO_STORE_DIR`; the old name keeps working.
- **Downgrade-safe:** 1.5.x reads history files written by 1.6.0.
- Data left by the old blob store is deleted once it has been untouched for 7 days.

### Removed

- The source, benchmarks and tests of the custom blob store.

## [1.5.6] - 2026-08-27

### Fixed

- Blob-store locks could fail when the store path was spelled two ways, a pid was reused or a lock holder stalled.

## [1.5.5] - 2026-08-26

### Changed

- A snapshot store whose workspace disappeared is evicted only after 24 idle hours and stays recoverable for 7 days.
- Shutdown gc runs after the eviction sweep instead of racing it.

## [1.5.4] - 2026-08-25

### Fixed

- Retention in one process could delete the history of a session open in another.
- An expired session regains undo on its next turn instead of still being reported as expired.
- The storage cap evicts the oldest sessions first, but never one that is open in any process.

## [1.5.3] - 2026-08-25

### Fixed

- A turn recorded while an undo was still running could leave the undo history out of step with the worktree.
- `/undo` and `/redo` now wait briefly for the last turn to be recorded instead of reporting "Nothing to undo".
- An undo or redo no longer queues a redo invalidation for its own session navigation.

### Changed

- Resuming a session with an unreadable history file warns once and continues without file undo.
- A failed turn recording is logged to stderr instead of vanishing silently.

### Documentation

- Corrected the README and `SECURITY.md`, which now ships in the package.

## [1.5.2] - 2026-08-21

### Fixed

- Leftover runtime directories, leases, expiration markers and temp files are now cleaned up in the background.
- Windows: a store root given as a short (8.3) path was not recognized as the same folder.
- Fixed flaky tests.

### Changed

- Runtime directories record their hostname, so machines sharing a folder no longer risk deleting each other's.
- Internal cleanup of expiration-marker and lease handling.

## [1.5.1] - 2026-08-21

### Performance

- Git snapshots reuse one index across turns instead of re-hashing unchanged files.

### Fixed

- Large untracked trees in Git workspaces were re-hashed at the start of every turn.

## [1.5.0] - 2026-08-19

### Added

- Non-Git workspaces are snapshotted through a private Git repository; set `OMP_UNDO_REDO_PRIVATE_GIT=0` to keep the blob store.
- Private repositories skip the built-in ignore list (`node_modules`, `dist`, `.omp` and similar).
- Private repositories are garbage-collected after every 20 snapshots and evicted when their workspace disappears.

### Fixed

- `info/exclude` grew on every launch.
- Turns, `/undo` and `/redo` wait at most about 3 s for a running snapshot, so a huge non-Git workspace no longer hits the host's 30 s timeout.
- A slow snapshot could be recorded against the wrong turn.

### Changed

- Undo history from the blob store is not visible after upgrading unless `OMP_UNDO_REDO_PRIVATE_GIT=0` is set.

## [1.4.1] - 2026-08-18

### Fixed

- Resuming a session left at an undone turn, or at another place in the session tree, discarded its whole file history.
- Browsing the session tree no longer changes the undo position on resume.

### Changed

- Removed unused history-loading code.

## [1.4.0] - 2026-08-17

### Changed

- Internal refactor: `BlobStore` is split into smaller modules, with no behavior change.
- `dist/core/blob-store.js` moved to `dist/core/blob-store/index.js`.
- Added a `package.json` `exports` map, so undocumented deep imports into `dist/` now fail.

## [1.3.3] - 2026-08-14

### Performance

- Non-Git snapshots lock only their own workspace, so a slow one no longer blocks other sessions.
- The store lock is held only while a snapshot is published, not while the workspace is read.

## [1.3.2] - 2026-08-13

### Performance

- Cleanup of the shared store runs in the background after startup instead of delaying the first undo or redo.
- Cleanup skips its full scan when nothing was expired or evicted.
- The blob store tracks its size as it changes instead of re-scanning for every evicted session.

## [1.3.1] - 2026-08-13

### Performance

- Non-Git workspace walks no longer call `realpath` for every entry.
- Non-Git workspace walks read folders and file metadata in parallel, up to `walkConcurrency` (default `16`, at most `64`).
- An unchanged workspace no longer rewrites its tree manifest.
- Added `npm run bench:walk` to measure non-Git snapshots.

## [1.3.0] - 2026-08-12

### Added

- Session histories untouched for longer than `OMP_UNDO_REDO_RETENTION_DAYS` (default `2`) are deleted at startup.
- `OMP_UNDO_REDO_MAX_STORE_MB` (default `1024`) caps the non-Git blob store by deleting the oldest inactive histories.
- Expired history is reported as expired instead of missing or corrupt.
- Sessions open in the same process are never expired at startup.

### Changed

- History files use schema v2; v1 files still load.
- Expiration also deletes stale active refs and always runs garbage collection.
- Setting the retention or the storage cap to `0` turns it off.

### Documentation

- Documented retention and the storage cap.

## [1.2.5] - 2026-08-10

### Changed

- Add `peerDependenciesMeta` for `@oh-my-pi/pi-coding-agent` in `package.json` to mark the peer dependency as optional, preventing package managers from installing duplicate OMP package instances in plugin directories.

### Performance

- Optimize non-Git snapshot restoration and history verification by validating blob existence only for changed paths in `BlobStore` and deduplicating shared tree checks per history load in `BlobHistoryStore`.

## [1.2.4] - 2026-08-10

### Performance

- Cache unchanged non-Git workspace files in `BlobStore` using file fingerprints (size, mtime, ctime, birthtime, dev) and a racily-clean guard to avoid unnecessary disk re-reads.

## [1.2.3] - 2026-08-07

### Changed

- Reuse and safely normalize the private Git snapshot index between turn boundaries, avoiding repeated content hashing for unchanged tracked files while preserving fresh-index ignore and type semantics.

## [1.2.2] - 2026-08-07

### Fixed

- Keep skipped non-Git snapshot paths and overlapping parents or descendants untouched during partial undo and redo, preventing uncaptured files from being deleted.
- Reject pre-upgrade in-flight journals whose recorded mutations overlap skipped paths rather than replaying an unsafe deletion.

## [1.2.1] - 2026-08-06

### Changed

- Add Pi catalog discovery keywords and publish metadata for the package gallery.
- Update pinned installation examples to version 1.2.1.

## [1.2.0] - 2026-08-04

### Added

- Add file undo/redo for non-Git workspaces through a content-addressed snapshot store.

## [1.1.0] - 2026-08-01

### Added

- Publish authoritative schema-2 Undo/Redo action state for Git and non-Git sessions.
- Publish selected session leaf, navigation revision, action availability, and exact action results for external clients.
- Isolate runtime state by extension PID and runtime ID with atomic private files and best-effort cleanup.
- Add regression coverage for runtime-store ordering, isolation, stale cleanup, shutdown, filesystem failures, and lifecycle publication.

### Changed

- Reset stale action results when a session starts or resumes.

## [1.0.32] - 2026-07-31

### Added

- Preserve full undo and redo history across terminal restarts when the same session and worktree are resumed.
- Reconstruct session-only undo boundaries when durable Git checkpoint metadata is unavailable.

### Changed

- Retain completed checkpoints on graceful shutdown while continuing to release interrupted pending checkpoints.
- Replace the misleading pre-turn warning with state-specific empty-history and closing-session messages.

### Fixed

- Ignore OMP's trailing `session_exit` diagnostic entry when validating resumed history, so quitting with Ctrl+C does not downgrade a valid Git checkpoint to session-only undo.

## [1.0.30] - 2026-07-31

### Fixed

- Serialize overlapping undo and redo operations so each command advances exactly one checkpoint without corrupting the history position.

## [1.0.29] - 2026-07-31

### Added

- Add conservative owner-scoped checkpoint leases and automatic cleanup for provably stale same-host runtimes, with runtime-scope protection for Linux PID namespaces.

### Fixed

- Preserve full undo/redo through legacy ownerless fallback when lease publication is unavailable.
- Bound maintenance Git operations and keep stale cleanup asynchronous, compare-and-delete based, and safe under concurrent runtimes.

## [1.0.28] - 2026-07-31

### Fixed

- Make staged-state regression assertions stable across Git platforms by separating extension apply checks from Git index stat refreshes.
- Add owner-scoped checkpoint refs and automatic cleanup of those left by provably dead processes on the same machine.
- Make the Prettier verification gate honor the checked-out platform line endings so Windows CRLF worktrees do not fail on otherwise formatted files.

## [1.0.27] - 2026-07-31

### Fixed

- Clarify that full-mode `/undo` and `/redo` restore the worktree while leaving the Git index unchanged.
- Add regression coverage for staged-turn worktree/index divergence across undo and redo.
- Document how to inspect preserved staged and unstaged changes before committing.

## [1.0.26] - 2026-07-31

### Fixed

- Ensure clean `dist/` build by removing output directory before emitting compiled files and enforcing exact output path parity with `src/**/*.ts`.
- Automatically trigger clean build before `npm pack` and `npm publish` via `prepack` hook to prevent stale or orphaned generated artifacts from being packaged.
- Add package entry smoke check (`npm run smoke:package`) to verify the compiled extension loads and registers commands correctly without behavior changes to `/undo` or `/redo`.

## [1.0.25] - 2026-07-30

### Fixed

- Prevent temporary-directory allocation and cleanup failures during snapshot creation and patch application from bypassing session fallback or rejecting lifecycle events and commands.
- Catch temporary directory allocation errors in `createSnapshotCommit` and `applyCheckpoint` so before/after snapshot failures record session-only checkpoints and patch allocation failures report standard failure notifications without mutating state.
- Suppress temporary directory cleanup rejections in `finally` blocks so cleanup errors cannot override primary snapshot or patch results.

## [1.0.24] - 2026-07-30

### Fixed

- Treat session-only checkpoints as file-history continuity barriers so older Git patches are never applied across unknown file changes.
- Release invalidated private refs while allowing later Git checkpoints to start a new restorable file-history segment.

## [1.0.23] - 2026-07-29

### Fixed

- Keep every completed turn available for session-only undo/redo when Git file checkpointing is unavailable.
- Support full file checkpoints in initialized unborn Git repositories without changing `HEAD`, branch refs, or the real index.
- Report stable checkpoint-unavailability reasons in `/undo` and `/redo` notifications.

## [1.0.22] - 2026-07-29

### Fixed

- Clear redo history after successful unrelated session-tree, session-switch, or session-branch navigation while preserving undo history.
- Keep redo available for matching extension-generated navigation, no-op navigation, and cancelled navigation.

## [1.0.21] - 2026-07-29

### Fixed

- Allow `/undo` and `/redo` to navigate conversation-only turns whose snapshots have no file delta.
- Allow turns that change only ignored files to navigate without a false worktree-conflict failure.
- Preserve existing conflict handling for non-empty file deltas.

## [1.0.20] - 2026-07-29

### Fixed

- Release active and pending private checkpoint refs during graceful `session_shutdown`, including checkpoints tracked by previously visited sessions and repositories.
- Batch compare-and-delete private refs while preserving unrelated refs and leaving mismatched refs untouched.

## [1.0.19] - 2026-07-29

### Fixed

- Fixed subdirectory sessions using different before/after snapshot scopes, which could cause `/undo` to revert pre-existing changes elsewhere in the repository.

## [1.0.18] - 2026-07-29

### Fixed

- Fixed the critical branch-history rewind: checkpoints no longer use normal commits or `git reset`, so agent commits and branch refs remain unchanged.
- Preserved the user's real Git index during snapshot capture and file restoration.
- Made conflicting worktree changes fail safely instead of partially overwriting files.

## [1.0.17] - 2026-07-29

### Fixed

- Protect active undo/redo checkpoint commits with private refs so reflog expiry and aggressive Git garbage collection cannot invalidate navigation history.

## [1.0.16] - 2026-07-18

### Documentation

- Documented OMP and Pi installation commands, update commands, and project links.

## [1.0.15] - 2026-07-18

### Changed

- Added npm, repository, homepage, and issue-tracker links to package metadata and documentation.
- Documented `omp plugin install` and `omp plugin upgrade` as the supported OMP installation and update commands.

## [1.0.14] - 2026-07-17

### Fixed

- Finalize the file checkpoint on `agent_end` so redo captures the complete user request, including all tool-loop file changes.

## [1.0.13] - 2026-07-17

### Fixed

- Restore file changes with temporary Git checkpoints while keeping the active branch `HEAD` unchanged.
- Preserve local changes as unstaged files after undo and redo.

## [1.0.12] - 2026-07-17

### Fixed

- Removed the `git-undo` and `git-redo` commands.
- Replaced commit-based checkpoints with in-memory workspace file snapshots; undo/redo no longer creates commits or rewrites Git history.
- Bind session-tree navigation from the command context so `/undo` and `/redo` work with current OMP extension contexts.

## [1.0.11] - 2026-07-17

### Fixed

- Add a package-root `index.js` extension entry and `main` metadata for loaders that discover npm extensions through the package root instead of the manifest entry.

## [1.0.10] - 2026-07-17

### Fixed

- Declare the extension entry under both `omp.extensions` and `pi.extensions` so OMP/ Pi plugin loaders across supported releases discover the commands.

## [1.0.7] - 2026-07-16

### Changed

- **Breaking refactor**: undo/redo now creates Git checkpoints at each `turn_end` and uses `git reset --hard` to revert both file changes and session context.
- Added `pi.exec("git", ...)` integration for checkpoint creation (`git add -A`, `git commit`) and restoration (`git reset --hard`).
- Removed the old tree-only navigation approach (`redo-state.ts`, `invalidateIfDiverged`).
- Graceful fallback when Git is unavailable (extension does nothing rather than crashing).

## [1.0.6] - 2026-07-16

### Fixed

- Use per-session navigation state via `Map<string, SessionNavigation>` so undo/redo state is no longer shared and lost across sessions.
- `session_start` and `turn_end` handlers now correctly use the session context to operate on the right session's navigation state.

## [1.0.5] - 2026-07-16

### Fixed

- Track OMP's effective leaf after navigating to a user entry so redo remains available, including when the boundary is the session root.

## [1.0.4] - 2026-07-16

### Fixed

- Make the first completed interaction undoable by navigating to its user-prompt boundary.

## [1.0.3] - 2026-07-16

### Changed

- Published the initial public package version using the first unused npm version.

## [1.0.2] - 2026-07-16

### Changed

- Published the initial public package version after npm permanently reserved earlier attempted versions.

## [1.0.1] - 2026-07-15

### Changed

- Published the initial public package version under a new npm version after the registry permanently reserved the previously unpublished `1.0.0` version.

## [1.0.0] - 2026-07-15

### Added

- `/undo` navigation to the checkpoint before the latest completed user interaction.
- `/redo` navigation through the extension's in-memory redo history.
- OMP plugin-manifest registration through the `omp.extensions` package field.
- TypeScript build, type-check, lint, format-check, and test tooling.

[1.6.6]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.6.6
[1.6.5]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.6.5
[1.6.4]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.6.4
[1.6.3]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.6.3
[1.6.2]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.6.2
[1.6.1]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.6.1
[1.3.0]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.3.0
[1.2.5]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.2.5
[1.0.30]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.30
[1.0.26]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.26
[1.0.25]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.25
[1.0.24]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.24
[1.0.23]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.23
[1.0.22]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.22
[1.0.21]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.21
[1.0.19]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.19
[1.0.18]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.18
[1.0.7]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.7
[1.0.6]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.6
[1.0.5]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.5
[1.0.4]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.4
[1.0.3]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.3
[1.0.2]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.2
[1.0.1]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.1
[1.0.0]: https://github.com/Baylar55/omp-undo-redo/releases/tag/v1.0.0
