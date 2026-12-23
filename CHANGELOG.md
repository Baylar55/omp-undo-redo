# Changelog

All notable changes to `@baylarsadigov/omp-undo-redo` are recorded here.

## [Unreleased]

**Downgrade-safe.** Rolling back to 1.8.1 is safe: this release stores history and snapshots in the same format and places, and 1.8.1 again moves any snapshots that 1.6.4 or earlier left in a repository.

### Changed

- **Undo and redo run one `git diff-tree` fewer.** The check that keeps ignored files untouched listed the changed paths with its own `diff-tree` and parser. It now reads the list restore already makes, and restore lists again only when pinned paths change the target.

- **Sending an aborted prompt again no longer re-hashes the whole workspace.** The snapshot taken for the aborted prompt was discarded together with its index, so the next one started from scratch, which is slow in a large repository. The index is now kept.

- **Startup skips a git process for each recently used store.** The boot and shutdown sweep for stores whose project folder is gone ran one git per store before checking whether the store had been used in the last 24 hours, which rules eviction out anyway. Recently used stores are now skipped first; idle ones are checked as before.

- **Help links in messages open the troubleshooting guide of the installed version.** They pointed at the guide on `main`, whose recovery steps can describe a newer version than the one that wrote your snapshots. 1.8.1 and earlier still link to `main`.

### Fixed

- **`/undo` could report restored files while leaving a turn's edits in place.** Tools wait for the snapshot taken before their turn, but in two cases they did not, so the snapshot could already hold the turn's own edits and `/undo` said the files were restored without reverting them. The first is a prompt started twice while its snapshot was still running in a large repository: OMP does that when its system prompt changed meanwhile, and so does resending an aborted prompt. Its tools now wait, and `/undo` restores the files. The second is a turn whose start hung on git past OMP's 30 s limit. It is now recorded without a file snapshot, and `/undo` says its files were not restored.

- **A turn whose start hung on git past that limit could be missing from the undo history, or in it twice.** One that ended while git still hung was not recorded, so the next `/undo` took back the turn before it as well. One whose start also opened a snapshot store that had been unavailable was recorded twice, so one `/undo` did nothing. It is now recorded once.

- **A session idle for over 24 hours lost its reusable snapshot index.** Another OMP starting up deletes temp index folders untouched for 24 hours, and nothing touched the folder of a live but idle session. Its next turn then rebuilt the index from scratch, a slow snapshot in a large repository. A running OMP now touches its index folders every 10 minutes.

- **`/undo` and `/redo` could freeze for up to 25 s after a turn.** A turn still held open for a continuation (every turn on Pi before 0.80.4) was recorded inside the command, which waited for its whole after-snapshot. In a large repository the command hung with no feedback instead of the documented 3 s. It now waits at most the capture deadline (3 s) for that turn and otherwise says the last turn is still being finalized; the snapshot finishes in the background.

- **`/undo` and `/redo` could report success while a file they should have deleted was still there.** When Git cannot delete a file, on Windows usually because another program has it open, `git apply` only warns and still reports success, and so did the command. Every deletion is now checked on disk. If a file is still there, the other files are put back and the command reports that it failed, so you can close the program and try again.

- **Linux/macOS: `/undo` could delete an ignored file if Git was killed at the wrong moment.** Restore asks Git which files are ignored, so that a file such as `.env` that the turn stopped ignoring, or force-added and committed, stays on disk. If that Git process was killed (for example by the out-of-memory killer), its exit code read as "nothing is ignored". A killed Git process now counts as a failure, and the command stops before it changes any file.

- **Undoing a turn that replaced a folder with a symlink was refused.** The command said the files sit under a symlink, although the same undo removes that symlink before it writes the folder back. The same happened when redoing a turn that replaced a symlink with a folder. Both now work. Files under a link that the restore does not remove are still refused.

- **A Git error during `/undo` or `/redo` could be blamed on your own changes.** When a restore does not apply, Git is asked whether the worktree changed. If that check itself failed (a missing object, an unreadable file), the command said "Worktree changed" even on a clean worktree. It now reports that the restore failed and how to log the cause.

- **Linux/macOS: a timed-out git left its child processes running.** A git command past its deadline was stopped with a signal to git alone. A store gc past its 15-minute ceiling died, but its repack kept writing the store after gc had released its lock, so the next gc could repack the same store at the same time. On Linux and macOS each git command now runs in its own process group and a timeout stops the whole group, as Windows already did. A side effect there: a gc running when the terminal closes is no longer killed with it; it dies on its next write to the closed output pipe instead.

- **Two OMP processes could clean up the same snapshot store at the same time.** Git's own lock covers only `git gc`, not the two steps before it: copying the snapshot content your repository no longer reaches into a protected pack, and pruning. Processes started together each repeated both steps on every store that needed a gc, and could remove the protection from each other's pack; an aggressive prune of your repository before the next cleanup (`git reflog expire --expire=now --all && git gc --prune=now`) could then break a checkpoint. One lock per store now covers all three steps, and a process that finds a store locked skips it. The lock of a killed process is normally taken over at once on the same machine, and in any other case after 2 hours.

- **A long-running OMP process stopped expiring snapshots after its first minutes.** Retention ran once per process: each store's expiry was cached for the process lifetime and the all-stores sweep started only at the first session. An always-on OMP (or a remote host serving sessions) kept plaintext snapshots of files like `.env` past the promised retention. The sweep now repeats every 12 hours, or every quarter of the retention when that is shorter than two days (never more often than every 10 minutes).

- **A clock that had run ahead kept snapshots past the promised retention.** A history file or session marker dated in the future never looked old, so the session's snapshots stayed until real time caught up with that date. Such a file now ages from the first sweep after the clock is corrected. Snapshots that have no history file, left by a crash, still wait for their own date to pass.

- **Windows: a briefly locked file could leave a crashed turn's snapshots in the store.** Each process records which unfinished snapshots are its own, so that a later start can delete them after a crash. If an antivirus scan held that record open while it was written, the turn's snapshots went unrecorded, and after a crash nothing deleted them. The write is now retried for up to about a second.

- **An older version could overwrite history written by a newer one.** From this release on, a history file in a newer format than the running version knows is left untouched, so a rollback after a future format change does not destroy it. That session warns that its file history could not be loaded, and turns taken there are not saved.

- **A tampered history file could change other sessions' snapshots.** When OMP continues a session under a new id, the ref names in its history file are passed to `git update-ref`, and a name containing a line break could add commands, such as deleting other sessions' snapshot refs. This needed write access to your snapshot store. A history file with such a name is now refused.

- **Custom `gitRunnerFactory`: a failed restore was not rolled back when the runner had no `cwd`.** Files stayed half-restored. The rollback now uses the worktree path Git reports. The built-in runner always sets `cwd` and was not affected.

### Removed

- **Breaking: Node.js 22 or newer is required.** `engines.node` is now `>=22` and the `Promise.withResolvers` polyfill for Node 20 is gone. Node 20 reached end of life in April 2026, and Pi itself has required Node 22.19 since 0.75.5. OMP runs extensions under Bun and is not affected. A Pi still on Node 20 should stay on 1.8.x.

- **Breaking: the package entry exports only the extension.** The deprecated `readRetentionDays` and `resolveBackend` exports, internal helpers, are gone. The default export and the `OmpUndoRedoDependencies` type are unchanged.

- **Breaking: the package-root `index.js` is gone.** It only re-exported `dist/index.js` for loaders that skip the `omp`/`pi` manifest in `package.json`. None of the supported hosts does: OMP 18.3.2+ (and even OMP 16.5.2, current when 1.0.11 added the file) and every Pi with an extension loader read that manifest first, and its entry is `./dist/index.js` (as are `main` and `exports`), so installs through OMP or Pi are unaffected. A settings entry that names `omp-undo-redo/index.js` directly must name the package folder or `dist/index.js` instead.

- **Breaking: snapshots that 1.6.4 and earlier left in a repository are no longer moved out of it.** 1.6.0 to 1.6.4 kept Git-mode snapshots in the repository itself (refs under `refs/omp-undo-redo/`, files under `.git/omp-undo-redo/`), and from 1.6.5 every session start moved them into the snapshot store. That migration is removed. A repository that no 1.6.5 to 1.8.x session has opened keeps both, and nothing expires them: their undo history is not loaded (it is far past the default 2-day retention anyway), and `git push --mirror`, `git clone --mirror` and `git bundle create --all` still export the refs, untracked files such as `.env.local` included. Before upgrading, start one session in each such repository with 1.8.1. Or close every OMP or Pi process using the repository and delete them from its top folder:

  ```bash
  git for-each-ref --format='delete %(refname)' refs/omp-undo-redo/ | git update-ref --stdin
  rm -rf "$(git rev-parse --git-common-dir)/omp-undo-redo"
  ```

  ```powershell
  git for-each-ref --format='%(refname)' refs/omp-undo-redo/ | ForEach-Object { git update-ref -d $_ }
  Remove-Item -Recurse -Force (Join-Path (git rev-parse --git-common-dir) omp-undo-redo) -ErrorAction SilentlyContinue
  ```

  With the refs gone nothing exports the snapshots, but their content stays in `.git/objects` until `git gc` prunes it. `git gc --prune=now` removes it at once; run it only while no other Git command is using the repository.

- **Breaking: history files from 1.6.4 and earlier are no longer read.** Since 1.6.5 a history file was rewritten in the current format (schema 3) the first time it loaded; reading the older formats (schema 1 and 2) is removed. A session not resumed since then warns that its file history could not be loaded: `/undo` still moves the conversation but cannot restore its earlier file changes, and its next turn replaces the file. A session OMP continued from it under a new id starts without that history and without the warning. Such a history is far past the default 2-day retention: the retention sweep still expires these files in the snapshot store, but never those left in `.git/omp-undo-redo/` (see above).

## [1.8.1] - 2026-11-21

### Changed

- **Navigation result exhaustiveness check.** Added a build-time exhaustiveness check for `NavigationResult` in `runNavigation` and enabled `@typescript-eslint/switch-exhaustiveness-check`; an unhandled status falls back to an error notice.

- **Restore diffs the two snapshots once.** Restore ran the same `git diff-tree` up to four times (changed paths, case-rename check, `.gitattributes` re-conversion, rollback), each with its own parser. It now runs once and every step reads the same records.

### Fixed

- **An empty `OMP_UNDO_REDO_RUNTIME_DIR` put runtime state in the working directory and dropped it from file history.** The store root treated an empty value as unset, but the runtime root resolved `""` to the current directory. Each process then created a `<pid>/` folder in the workspace, which snapshots captured, and the working directory counted as one of the extension's own folders: launched from a subdirectory of a repository, that subdirectory was left out of every snapshot and left untouched by every undo and redo. An empty value now falls back to `~/.omp/omp-undo-redo/runtime`, matching the store root. `<pid>/` folders already created in a repository are not removed; delete them by hand.

- **An empty `OMP_UNDO_REDO_STORE_DIR` hid a set `OMP_UNDO_REDO_BLOB_DIR`.** The empty value was picked over its alias and then treated as unset, so the store went to the default root instead of `OMP_UNDO_REDO_BLOB_DIR`. An empty value now falls through to the alias.

- **Running an older version next to this one lost its recent undo history.** Each start moves history files an older version left in `.git/omp-undo-redo/` into the snapshot store, but a file the store already held was kept and the legacy copy deleted unread. After one migration, an older version still running kept saving that session to `.git`, and the next start deleted those saves, so turns taken after the first migration were missing from `/undo`. The legacy copy now replaces the store's file when its modification time is newer.

- **Windows/macOS: undo/redo deleted a file an upper-case `.GITIGNORE` ignored.** Git on a case-insensitive file system reads `.GITIGNORE` as `.gitignore`, but restore collected only lower-case `.gitignore` files to decide which paths a snapshot left out because they were ignored. A `.GITIGNORE` listing `.env`, a turn that removed that line, then `/undo`: `.env` was deleted from disk (a lower-case `.gitignore` kept it). Ignore files are now matched in any case, at restore and when a snapshot checks for a changed ignore file.

- **Undo/redo of a rename overwrote or moved the user's later edit without a conflict.** The restore patch was the one restore step that let `git diff` detect renames. A turn that renamed `x.txt` to `y.txt`, followed by a user edit to `y.txt`, then `/undo`: the rename section moved the edit back into `x.txt`, and when the turn also changed a `.gitattributes`, `x.txt` was rewritten from the snapshot and the edit was lost, both reported as applied. The patch now uses `--no-renames` like every other step, so the edited file is a deletion `git apply --check` refuses, reported as a conflict on `y.txt`.

- **Git 2.25: undo/redo listed the store's own folders as unreadable.** With the snapshot store inside the worktree (a home directory that is a Git repository), Git 2.25 still walks the store folders `git add` excludes and warns about ref folders it cannot open. Each snapshot recorded those as unreadable folders, so a clean undo or redo reported store paths as files it could not read. Warnings under the extension's own folders are now ignored at capture; those folders are never snapshotted and stay pinned on restore. Snapshots already taken keep the old note.

- **OMP 18.20+: a session moved to a new id lost its file undo.** OMP moves a session it cannot keep writing (another live omp process has it open, for example after `/resume` of a session open elsewhere, or the file changed on disk) to a new file with a new session id, and `/resume` of the old session opens that copy. No event announces it, and history is kept per session id, so the turn running at the move was never recorded, every earlier turn undid only the conversation ("the resumed turn has no usable file checkpoint"), and the old id kept its liveness heartbeat until exit. The extension now follows the header's `continuationOf`: a live session's record, its turn in flight and its history move to the new id, and a resumed copy without history of its own adopts the old session's, up to its cursor and only for turns the copy holds (its redo is dropped, as on any switch). Snapshot refs are copied, never moved, so the old session keeps its history too. `/resume` of the copy from the old session is a switch, not a move: the old session's record is released, never taken over, even while its last turn is still finalizing.

- **An inherited commit identity or date failed every snapshot.** `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` set to a value git cannot parse, or an empty `GIT_AUTHOR_NAME`/`GIT_COMMITTER_NAME`, made `git commit-tree` exit 128, so every turn's snapshot failed; set to valid values, the name and email also replaced the snapshots' own `omp-undo-redo` identity. The git runner now drops the six `GIT_AUTHOR_*`/`GIT_COMMITTER_*` variables from the inherited environment, like the repository and pathspec ones it already drops.

- **File undo/redo was broken on Git 2.25–2.27.** Restore passed `git diff --no-relative` and pinning `git diff-tree --no-relative`, an option added in Git 2.28; older git rejected it, so every `/undo` and `/redo` failed, and in a Git repository with commits every turn's snapshot failed at pinning. `git diff` now gets `-c diff.relative=false` (same effect on 2.28+, ignored by older git, which has no `diff.relative`), and `diff-tree` drops the flag: plumbing never reads `diff.relative`. The drift check behind a failed restore, which had no guard, gets the same `-c`: with `diff.relative=true` and a host runner without a cwd started in a subfolder, it missed changes outside that folder and reported a generic failure instead of the conflicting files. The README now states the minimum, Git 2.25 (`reset --pathspec-from-file`).

- **A reftable default made snapshot stores that were never cleaned up.** With `init.defaultRefFormat=reftable` (or `GIT_DEFAULT_REF_FORMAT=reftable`) set by the user, `git init` created Git-mode and Private-Git stores with the reftable backend. Its `refs/heads` stub file looked like a ref, so gc and eviction kept such stores forever, and the loose-ref fallback for a failed ref deletion could never release one. Stores are now always created with the files backend (`GIT_DEFAULT_REF_FORMAT=files`; git before 2.45 ignores it and only knows files). Stores already created as reftable are kept as they are.

- **A branch naming a missing commit was treated as unborn.** When the branch HEAD names a commit whose object is missing or unreadable, `git show-ref --verify` exits 128 (`bad ref`), and a timed-out probe also has a nonzero exit. The snapshot code treated both like a branch that does not exist yet: it seeded an empty index and re-hashed the whole worktree, and the turn then failed with a generic snapshot error. A missing commit now gets the `invalid_head` notice, the same as a malformed HEAD. A probe that times out (`rev-parse`, `symbolic-ref` or `show-ref`) now counts as a failed snapshot, like a git that could not start, and is no longer reported as an invalid HEAD or an unborn branch.

- **An exported `GIT_LITERAL_PATHSPECS=1` made every snapshot fail.** Git commands inherited the user's global pathspec settings (`GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS`, `GIT_ICASE_PATHSPECS`), which override the `:(top)` and `:(exclude,literal)` pathspecs the extension passes. With `GIT_LITERAL_PATHSPECS=1`, `git add -A -- :(top)` looked for a file literally named `:(top)` and failed, so no turn got a checkpoint; the others could make restore and ignore-rule pathspecs fail or silently match nothing. All four are now dropped from the environment of every git command, as `GIT_DIR` and the other repository variables already are.

- **A live process's runtime directory was deleted after 24 h by a process in another PID namespace with the same hostname.** WSL distributions and `--network host` containers sharing a runtime root cannot probe each other's pids, so the stale-runtime sweep judged `runtime/<pid>/` by age alone. Session writes go to `runtime/<pid>/sessions/` and never refreshed the directory's own mtime, so after 24 h the other side's sweep reaped a directory that was still publishing `/undo`/`/redo` state. The owning process now touches its runtime directory hourly while it is in use and the directory still carries its own marker; a process stopped or suspended for over 24 h can still be reaped.

- **Non-Git folders: a file named like a built-in ignored folder was never snapshotted.** The built-in ignore list (`build`, `out`, `dist`, `target`, …) was seeded into the private store's `info/exclude` without a trailing slash, so it matched files too: a `build` script at any depth was left out of every snapshot and `/undo` could not restore it. The entries are now directory-only (`build/`), and an existing store's entries are rewritten in place on the next launch. Any bare line with one of these names is rewritten, including one added by hand to keep a file out: such a file is now snapshotted, so list it in a `.gitignore` instead. A symlink with one of these names is now snapshotted as the link itself; a Windows junction still counts as a folder. Directory-only rules make the full ignore check slower (about 3.4× at 5,000 files) where none applied before: a `.gitignore` with one, or a store kept inside the workspace (whose own entry is one), already paid this. That check runs on the first reused snapshot after a launch, after an exclude rule or a `.gitignore` changes, and on every snapshot while an ignored `.gitignore` sits beside captured files; other snapshots check only the files added since the last one.

- **In Pi, edits made by an automatic retry or compaction resume could not be undone.** Pi's `agent_end` has no `willContinue`: Pi runs retries and compaction resumes as more `agent_start`/`agent_end` loops of the same run, then (0.80.4+) ends the run with one `agent_settled`. The turn was finalized at the first `agent_end`, so later loops' edits fell outside every checkpoint and `/undo` left them in place. Pi is now recognised by the `reason` its `session_start` carries (OMP's has none): every `agent_end` keeps the turn open and `agent_settled` records it. On Pi before 0.80.4, which has no `agent_settled`, the next prompt, command, tree navigation, switch or fork records it; quitting first loses it. Pi before 0.65 sends no `reason` and keeps the old behaviour. Forks are covered through Pi's `session_before_fork` (its name for `session_before_branch` since Pi 0.43), now subscribed. OMP is unaffected. Tests now drive Pi's event order: a retry in the process's first run, quitting right after a run, Pi without `agent_settled`, a fork, a `/new` that clears the left session's redo, and a quit that keeps it.

- **In Pi, `/new`, `/resume` and fork kept the left session's redo.** The README says any successful session navigation clears redo, and OMP clears it at `session_switch` and `session_branch`. Pi has neither event: it shuts the extension copy down and starts a new one, so the left session's redo survived, and a later `/redo` there replayed a turn from before the switch. Pi's `session_shutdown` names its reason, and for `new`, `resume` and `fork` the shutdown now clears that session's redo before it detaches anything. A quit or reload still keeps redo, as a restart does. OMP's shutdown carries no reason and is unchanged.

- **`/undo` or `/redo` typed while the agent was working could report "busy" after the run ended.** The command waits for the host's agent loop and for the run's `agent_end`, but OMP delivers `agent_end` before it stops counting the prompt as in flight, and `isIdle()` stays false until then, so the busy check that follows could refuse the command. It now waits up to the capture deadline (3 s by default) for the host to report idle. A command issued while the host stays busy now waits that long before reporting "busy" instead of answering at once.

- **Undoing the first turn of an empty session restored the files but left the conversation in place.** A turn that started with no session entry recorded no entry to go back to, so `/undo` skipped the session navigation, moved the undo cursor, and reported that it had moved. It now navigates to the turn's first entry, and the host lands on that entry's parent: the empty session. The first prompt is not put back in the editor (the extension API's navigation does not return it); `/redo` brings the turn, prompt included, back into the conversation.

- **A folder Git could not open was silently left out of the snapshot, and undo reported full success.** `git add -A` only warns and exits 0 on a folder it cannot open (no read permission, or on Windows a path past 260 characters with `core.longpaths` off), dropping its tracked entries (Windows long paths) or keeping stale ones and skipping its untracked files. An undo across a snapshot taken while the folder was readable then deleted or reverted its files and reported a complete restore. Such a folder is now recorded as outside the snapshot like an unreadable file: undo and redo between that snapshot and any other leave the folder and everything under it as it is, and report a partial restore naming it. When Git's warning cannot name the folder exactly (a name with a newline, another control character, `?`, or bytes that are not UTF-8), the snapshot fails instead and the turn has no file undo. An undo or redo that would have to leave alone a path whose name is not UTF-8 (a file inside such a folder, or an unreadable file) fails and writes nothing; with `OMP_UNDO_REDO_DEBUG=1` the debug log names the path (`restore-pin-not-utf8`). Snapshots taken by earlier versions carry no such record and are restored as before.

- **A restore that failed partway, or whose rollback failed, gave the user nothing to restore the files from.** When `git apply` failed after it had started writing and the rollback could not put every file back (or the attribute re-checkout after a successful apply failed), the restore reported the same generic failure as one that wrote nothing. When session navigation was cancelled and putting the files back failed, the message only said to inspect the worktree. Both now report that files may be left between the snapshots and name the snapshot store and both snapshot hashes, with the same manual steps as a restore interrupted by a killed process ([Restoring files after an interrupted undo or redo](./docs/troubleshooting.md#restoring-files-after-an-interrupted-undo-or-redo)). Undo history still points at the snapshot from before the command. A failed write whose rollback brought the worktree back to where `git apply --check` passes keeps the plain failure message, and an apply whose git process never started no longer rolls back, which could restore a file the user had deleted since the check.

- **A restore that failed before writing anything still rolled back, reverting the user's own deletes and truncations.** A file deleted or emptied between `git apply --check` and `git apply` makes apply refuse the whole patch without touching the worktree, but the rollback read that missing or empty file as one apply had removed and restored it from the snapshot. When `git apply --check` repeats apply's failure word for word, apply stopped at its own check: the rollback is skipped and the restore reports a conflict naming those files instead of a generic failure. A failed write still rolls back as before.

- **Snapshots with no HEAD commit re-checked every captured file against the ignore rules.** A Private-Git store never gets a HEAD, and neither does a Git repository before its first commit, so the reused snapshot index ran `ls-files --ignored` over the whole index on every snapshot. With a directory-only pattern such as `build/` in a `.gitignore`, that took about 270 ms at 20,000 files against 40 ms for the `add -A` itself, and a turn's two snapshots took about 0.9 s instead of 0.5 s. The index now remembers the tree and exclude rules it was last pruned under and checks against the ignore rules only the entries added or typechanged since; the check now costs about 60 ms (an index diff and a walk of the untracked files, both still proportional to the worktree), and a snapshot about 165 ms. A changed `.gitignore`, `info/exclude` or `core.excludesFile`, or a `.gitignore` that ignores itself next to captured files, still checks every entry. Git repositories with a commit are unchanged.

- **Git mode captured no snapshot when the repository path held `;` (Windows) or `:` (POSIX).** The user's object directory went into `GIT_ALTERNATE_OBJECT_DIRECTORIES` unquoted, and Git splits that variable on the platform's path-list separator, so every turn failed with `before_snapshot_failed`. The path is now passed as a C-style quoted entry, which Git reads whole.

- **Undoing a turn that changed a `.gitattributes` restored files with the wrong line endings, and `/redo` then always conflicted.** `git apply` converts the files it writes under the attributes on disk before the patch, so undoing a turn that added `*.txt text eol=crlf` wrote the restored `.txt` files with CRLF instead of their original LF, and the next `/redo` (or the compensation of a cancelled undo) read those untouched files as edited and refused with a conflict. When a restore changes a `.gitattributes`, the files it wrote exactly as the snapshot holds them are now checked out again under the snapshot's own attributes, byte for byte as `git checkout` would write them. A file the user edited outside the turn's hunks keeps the merge `git apply` made.

- **`/undo` after a `!command` run during a turn hung for 30 s and destroyed its own redo.** OMP holds the output of a `!command` run while the agent is streaming until the next prompt or tree navigation, and `navigateTree` appends it before reading the leaf it reports as `oldLeafId`. The own-navigation check required that leaf to be the one the undo started from, so the undo's own `session_tree` event looked foreign, queued a redo invalidation behind the running undo, and deadlocked until the host's per-handler cap; the invalidation then dropped the just-undone checkpoint and `/redo` found nothing. The check now matches on the landing leaf alone, and a `session_tree` event that arrives during an undo or redo's own navigation no longer waits for that navigation to finish.

- **Eviction set aside a store still in use when its workspace was missing only on this machine.** A store counted as abandoned once its workspace path read as missing and its top-level files were a day old. With a store root shared between machines (an NFS/SMB home, or WSL and Windows sharing `~/.omp`), one machine evicted another's store, even with a fresh owner lease, because leases and `.active.*` heartbeats sit two levels down and were never counted as activity. On one machine, a workspace on an unplugged drive or an unmounted mount point read the same, and its history was deleted 7 days later. Owner leases and session heartbeats now count as activity, and a store whose `config` cannot be read is kept. Each store now records the machine that last opened it (`omp-undo-redo.host`, a hash of its host ID and hostname) and the volume of its source (`omp-undo-redo.volume`). A machine evicts a stamped store only if it stamped it, and only while the source's volume is mounted (on Windows, the same volume serial). Machines that share a home directory are told apart when their hostnames differ; ones that share both the host-id file and the hostname still look like one. Older stores get both stamps on their next launch; until then they are judged as before, except that a missing drive letter or a `/…` path on Windows no longer counts as gone. A store of a retired or renamed machine is no longer evicted automatically: see [Snapshot stores of another machine](./docs/troubleshooting.md#snapshot-stores-of-another-machine). Stores an earlier version already set aside are still deleted 7 days after that; to get one back first, see [Recovering a store set aside by eviction](./docs/troubleshooting.md#recovering-a-store-set-aside-by-eviction).

- **`/undo` right after a run ended could undo the turn before it and strand that turn.** OMP delivers `agent_end` to extensions only after its own post-run work (retries, compaction, `session_stop` hooks) and behind other extensions' handlers, while the command's idle wait already returns. An `/undo` in that gap reverted the previous turn while the run's own turn was still unrecorded; the late `agent_end` then recorded it over the undone branch, so `/redo` found nothing and the reverted turn could not be undone again. `/undo` and `/redo` now wait up to the capture deadline for a started run's `agent_end`, and otherwise refuse with "still being finalized", leaving the worktree unchanged.

- **A message typed while the agent was working made the edits before it impossible to undo.** OMP emits `before_agent_start` again for a steering or follow-up message delivered into a running agent loop, but the loop still ends with one `agent_end`. Each such event was taken for a new turn: the checkpoint taken at the prompt was released and replaced, so `/undo` restored only the edits made after the message and the earlier ones could no longer be undone. A `before_agent_start` between `agent_start` and `agent_end` that follows the run's own prompt now joins that turn, so one `/undo` restores the whole run.

- **Edits made by an automatic retry or continuation could not be undone.** OMP ends a run with `agent_end` and `willContinue: true` when it has already scheduled a continuation: a retry (auto-retry, empty, unexpected or malformed stop), a todo or plan reminder, or a resume after async work. These start with no prompt and so no `before_agent_start`. The turn was finalized at that `agent_end`, so the continuation's edits fell outside every checkpoint: `/undo` reported success and left them in place. Such an `agent_end` now keeps the turn open, and the continuation's own `agent_end` finalizes it, so one `/undo` restores the whole run. A continuation that arrives as a prompt of its own (compaction's auto-continue, a `session_stop` hook's) is still its own turn, as before. A continuation that never starts (a skipped retry, an async wake that never comes) is ended by whatever follows: the next prompt, `/undo` or `/redo`, or a tree, session or branch navigation. One still held open when OMP exits is not recorded, like a run interrupted by exit.

- **`/undo` could rewrite an identical block elsewhere in a file and report it restored.** `git apply` takes the nearest match of a hunk's lines at any offset, so once the user edited the lines a turn changed, a repeated block further down the file matched instead and was overwritten. A restore now checks every hunk git placed at an offset against the worktree's own changes since the snapshot: it proceeds only when those changes leave the hunk's lines intact and shift them by exactly that offset (lines inserted or removed above still restore), and otherwise refuses with a conflict naming the file.

- **Retention deleted the history of a session whose process was suspended for more than a day.** The only proof another process held a session was the mtime of its `.active.<hash>` marker, refreshed every 10 minutes and stale after 24 h. A process stopped (Ctrl+Z, `SIGSTOP`) or asleep longer than that and the retention window stopped beating, and the next OMP started on the same machine deleted its refs and history JSON and wrote a tombstone: every earlier turn came back as a removed checkpoint on resume. The marker now records its writer's pid and runtime scope (boot, plus PID namespace on Linux), written atomically; a stale marker whose writer shares this process table and is not proven gone by a pid probe keeps the session (and the marker itself), as does one hidden by any error other than a missing marker or history path. The hostname is not compared, as it can change while a laptop sleeps. A gone writer, an empty or older marker, or one from another scope ages by mtime as before, so a sweeper in another container or on another machine sharing the repository (including any sweeper outside a `docker pause`d container) still expires by the 24 h rule. A recycled pid, or another machine whose scope collides, only delays expiry. A session left by `/new`, `/resume`, fork or handoff drops its pid claim (after any beat already in flight; the marker is removed if it cannot be emptied), so it still expires while the process that left it keeps running.

- **On Windows and macOS, a pid reused after a reboot kept a dead owner's refs and runtime directory.** The runtime scope there was one constant per platform, so a lease or `runtime/<pid>/` marker from an earlier boot was pid-probed against this boot's processes, and while an unrelated process held that pid, its pending checkpoint refs (and the snapshots they keep) and the directory were never reaped, and external clients saw its stale action state. The scope now includes the OS boot ID (`PrefetchParameters\BootId` in the registry on Windows, `kern.bootsessionuuid` on macOS), read once at startup, so an earlier boot's lease is handled as remote (reaped after 7 days without a refresh) and its runtime directory once it is 24 h old. The boot time computed from the clock and uptime was not used: a clock step would change it mid-boot and make a live owner look remote. If the boot ID cannot be read, the scope stays as before. After upgrading, leases and runtime directories written by the earlier version count as another scope, so one left by a process still running the earlier version is pid-probed no more; its leases stay while it refreshes them, and its `runtime/<pid>/` can be reaped once 24 h old.

- **Every turn made about 19 blocking `realpathSync` calls.** Capture, restore and the gc counter
  re-canonicalized the store root, the store's `repos/` dir, the runtime root and the worktree on
  each call, which blocks the event loop on a slow or stalled network home directory. The owned
  paths and the gc key are now computed once per repository and reused.

- **On Linux and macOS, a worktree whose name ends in a space resolved to the trimmed path.**
  `git rev-parse` output was `trim()`med, so `proj ` became `proj`: with a sibling `proj` folder,
  snapshots, restores and exclude-rule reads ran against the wrong repository. Only the line
  terminators are now stripped from `rev-parse` and `config --path` output.

- **A failed undo or redo gave no next step.** Timeouts, patch errors and rolled-back applies all
  reported only "Could not restore the Git checkpoint." The notice now says to restart the agent
  with `OMP_UNDO_REDO_DEBUG=1`, retry, and links to the debug-trace section of the troubleshooting
  guide. Restore errors that run no git command (a temp-directory failure, a throwing rollback) are
  now logged there too, so the log is not empty for them.

### Documentation

- **SECURITY.md no longer implies Git-mode snapshot objects are `0600`.** A Git-mode store sets
  `core.sharedRepository=0600`, but capture runs in the user's repository, so loose objects take
  that repository's setting and the umask (typically `0444`). Their privacy rests on `repos/`
  being `0700`. The code is unchanged: passing `-c core.sharedRepository=0600` to capture would
  also change the modes Git LFS gives new objects in the repository's own LFS storage.

## [1.8.0] - 2026-10-22

### Changed

- **`npm run smoke:package` now tests the packed tarball.** It packs to a temp directory, fails on
  any missing or unexpected file, and loads every `main`, `exports`, `omp.extensions` and
  `pi.extensions` entry from the extracted tarball. Before, it loaded the working tree and
  `pack:check` only printed a file list, so a `files` or extensions regression still published.
  `pack:check` is removed. A `Thumbs.db` or `desktop.ini` in `dist/` or `docs/` now fails it too,
  since npm would publish them.

- **Source reorganized into layers.** Internal only: files moved from `src/core` into
  `infra/`, `store/`, `snapshot/`, `history/`, `runtime/`, `session/` and `host/`. No
  behavior, storage or API change.
- **README split.** The README now covers what users need: install, usage, what gets stored and
  configuration. Recovery steps, manual ref cleanup, the `MM` walkthrough and debug logging moved
  to `docs/troubleshooting.md`; timeouts, modes and runtime state to `docs/architecture.md`.
  `docs/` now ships in the package, and the interrupted-restore warning links to the recovery
  steps. The README also no longer says snapshots are kept only "until … idle for 2
  days": they are deleted at the next OMP start after that, and their data at a later `git gc`.
  It also no longer says setup is retried every turn without Git (only store setup is), or that
  `/undo` and `/redo` warn when the agent stays busy (the idle wait has no limit; only the 3 s
  waits for an in-flight snapshot or finalize warn).
- **OMP 18.3.2 or later is now required** (was 16.5.2). Subagent detection reads `ctx.agent`,
  which OMP added in 18.3.2: on 16.5.2 to 18.3.1 every subagent session was treated as a main
  session, writing snapshots and refs, and history that no one can `/undo`, waiting up to 25 s per
  tool call and rerunning the housekeeping sweeps. The peer dependency range now says so.
- **Rolling back to 1.7.0.** Mostly safe, with one exception. A session where `/undo` or `/redo`
  recorded a `checkpoint_removed` turn (see Fixed) has a history file that 1.7.0 refuses whole. 1.7.0
  then reports that the session's undo/redo file history could not be loaded and loses its file
  checkpoints. 1.8.0 or later loads that file again. Every other history and snapshot loads in
  1.7.0 as before.

### Fixed

- **Sessions started in a subfolder kept files that became ignored, and every reused snapshot
  paid a full ignore scan.** Reusing a session's snapshot index drops entries the current ignore
  rules exclude, since `add -A` never removes them. The removal took its paths relative to the
  session's folder, so in a subfolder session a file outside that folder that became ignored
  (a new `build/` or `*.log` rule, or an `info/exclude` edit) stayed in every later snapshot,
  where a fresh snapshot leaves it out. The paths are now root relative. The check also covered
  every index entry, and with a directory pattern such as `node_modules/` it took about 1.3 s for
  100k entries on Windows, twice per turn, several times the `add -A` itself. It now checks only
  the entries HEAD does not track (HEAD's are kept whatever the rules say), so its cost grows
  with the untracked files only.
- **Store gc no longer holds the whole pin list in memory.** Before a Git-mode store's gc, the
  object list `rev-list` prints (one line per object the snapshots hold and HEAD does not reach)
  was buffered, split and joined, about three copies of it at once. It is now piped into
  `pack-objects` as it arrives.
- **Legacy snapshot migration no longer holds the whole object list in memory.** Moving refs an
  earlier version left under `refs/omp-undo-redo/` into the store buffered `rev-list`'s list of the
  objects only those refs reach, then split and joined it, about three copies at once. It is now
  piped into `pack-objects` as it arrives.
- **Snapshots in a repository with no commits no longer hold the whole index listing in memory.**
  With an unborn HEAD (say, `git init` then `git add .` of a large tree), copying the staged blobs
  into a Git-mode store buffered `git ls-files -s`, one line with the full path per staged file,
  then split it, two copies at once. It is now read as it arrives and only the object ids are kept.
- **Seeding a snapshot index no longer holds the whole index listing in memory.** Each seed from
  the user's index checks that no entry carries a skip-worktree or assume-unchanged flag. That
  check buffered `git ls-files -v`, one line with the full path per tracked file, then split it,
  two copies at once. It is now read as it arrives, and the rest is ignored once an entry is
  flagged.
- **The runtime sweep could delete a live process's fresh runtime directory.** The sweep read a `runtime/<pid>` marker, found its pid dead and then removed the directory. If the pid was recycled in between and its new process had already installed its own `runtime/<pid>`, that new process's runtime state was deleted. The sweep now renames the directory aside first and deletes it only if the marker is unchanged; otherwise it renames the directory back.
- **Private-Git snapshotted shared temp directories.** Opening a non-git `/tmp`, `/var/tmp` or `C:\Windows\Temp` was refused only when it was the OS temp directory (`TMPDIR`/`TEMP`), which on macOS is a per-user `/var/folders/…` path and on Windows the per-user `%TEMP%`. Snapshots there copied other programs' and users' readable temp files into the store. Those roots are now always refused, like the home directory (session-only, `unsafe_workspace`); their subdirectories are unaffected. A store an earlier version created for one of them is evicted once idle for 24 hours, taking that workspace's undo history with it.
- **A failed restore rolled back nothing when a changed path started with `"`.** The rollback hashes the files apply may have written with one `git hash-object --stdin-paths` call, which C-unquotes a line starting with `"` and, when that fails, dies with "line is badly quoted" for the whole batch. One such path (POSIX only) left every path apply had already written in its target state. Every path is now sent C-quoted, which also lets the rollback revert (or, for a file apply created, remove) a path with a newline in its name, which it used to skip.
- **A global `core.hooksPath` or init template could stop every snapshot.** Snapshot stores ran the hooks of a global/system `core.hooksPath`, and the Git-mode store also those an `init.templateDir` seeded. A failing `reference-transaction` hook aborted `git init` (it writes `HEAD`), so no store could be created and every turn was session-only, and in an existing store it aborted every checkpoint ref write. Every store now sets `core.hooksPath` to a directory that never exists (`<store>/no-hooks`) and is created with no template; a store set up by an earlier version gets the setting on the next start. Hooks of the user's own repository are unaffected.
- **A save could fail on Windows while another process read the file.** History, intent and runtime-state writes replace the target with a single rename, which Windows refuses (`EPERM`) while another handle (an antivirus scan, a reader) holds the target open. The save was lost, and a runtime-state failure was swallowed silently. The rename is now retried for `EPERM`/`EACCES`/`EBUSY`: 5 tries, 200 ms apart, as directory renames already were.
- **A live owner whose lease looked stale to another host lost undo for good.** Another runtime deletes a remote owner's temporary v2 refs once its lease mtime is 7 days old by the scanner's clock, which also happens to an owner that is alive but was suspended, clock-skewed or unable to refresh for 7 days. A checkpoint still on those refs (a turn running at the time, or one whose promotion to history failed) then had its snapshots pruned by the next gc, and `/undo` failed on that turn on every try, so no earlier turn could be undone either. `/undo` and `/redo` now check such a checkpoint's refs first; once one is gone, the turn becomes session-only (`checkpoint_removed`: "this turn's file snapshot was removed from the snapshot store") and navigation moves past it.
- **`/undo` after `/new` or `/resume` could revert another session's edits.** A turn's after-snapshot still running in the background (past the 25 s `agent_end` wait) was checked only against its own session's next turn. When the user switched sessions meanwhile, the other session's tool edits landed in that snapshot, and a later `/undo` in the first session reverted them and listed them as restored. The check now counts turns of every session in the process, so such a turn is recorded as session-only (`file_history_gap`: "the next turn started before this turn's file snapshot finished"), and `/undo`/`/redo` in any session wait for every session's unfinished after-snapshot instead of only their own.
- **Losing file protection mid-session went unannounced.** Only a session that started without a usable store got a warning. When a snapshot, a ref write or the store failed later (a broken store, a full disk, a snapshot still running when the next turn started), every following turn became session-only in silence, and the user found out at `/undo`. Such a turn now warns once per session for each cause, e.g. "Undo cannot restore this turn's file changes: the file snapshot taken before this turn could not be saved."
- **A stale `packed-refs.lock` stopped every snapshot ref deletion for good.** A `git gc` killed during `pack-refs` (past its 15-minute ceiling, or dying with the terminal) leaves `packed-refs.lock` in the store, and git never removes it: new refs were still created, but every deletion and every gc failed, so refs and objects grew without limit. Each failed batch was also split in halves down to single refs, 2N−1 `git update-ref` calls each waiting out git's 1 s lock timeout (64 refs: 127 calls, 162 s). A batch that fails on `packed-refs.lock` is no longer split (one call), and the startup sweep deletes a `packed-refs.lock` older than 30 minutes before it expires refs or runs gc, so the refs go on the next start.
- **A sha256 default hash left a SHA-1 repository session-only for good.** With `init.defaultObjectFormat=sha256` (or `GIT_DEFAULT_HASH=sha256`) in the user's environment, the Git-mode snapshot store of a SHA-1 repository was created as SHA-256, so every checkpoint ref failed (`not a valid SHA1`) and every turn reported that its file snapshot could not be saved. The store is now always created with the repository's own hash, and a store left with the wrong one is renamed aside as `<store>.git.evicted-<timestamp>` (deleted after 7 days, like other evicted stores) and set up again on the next start. A store is no longer created while the repository's hash cannot be read.
- **Undo deleted a pre-existing ignored file that the turn force-added.** When a turn ran `git add -f .env` (with or without a commit) on an ignored `.env` already on disk, the before snapshot had no `.env` and the after snapshot did, and since no `.gitignore` changed the ignored-path shield was skipped: `/undo` deleted `.env`. The shield now checks every added or deleted path against the tree's ignore rules, whether or not a `.gitignore` changed, so undo and redo leave such a file as it is. Consequence of the same rule: undoing a turn that created and force-added an ignored file, or redoing one that `git rm`'d a tracked ignored file, now also leaves that file on disk, since the snapshot cannot tell it from a pre-existing one.
- **Undo deleted an excluded file when the turn edited `info/exclude` or the global excludes file.** Neither file is in the snapshot, so the ignored-path shield checked a path against today's rules: a turn that dropped `.env` from `.git/info/exclude` (or `core.excludesFile`, by default `~/.config/git/ignore`), or added `!.env`, put `.env` in the after snapshot only, and `/undo` deleted it. Each snapshot now records the exclude rules it ran under (an `Exclude rules:` line in its commit message, base64 of both files minus comments and blank lines), and the shield checks paths against them ahead of today's rules, so undo and redo leave such a file as it is. Snapshots taken before this release record none and are checked against today's rules as before. Snapshot messages now go to `git commit-tree` through stdin, since the rules can outgrow the Windows command line.
- **A Git failure in a repository subfolder snapshotted it as a Private-Git workspace.** When `git rev-parse` failed for any reason other than "not a git repository" (a timeout, `detected dubious ownership`, an unreadable config) in a folder without its own `.git`, the folder got a Private-Git store that ignores the repository's `.gitignore`, so ignored files such as `secret.env` landed in snapshots for the rest of the session. Only git's "not a git repository" verdict (read under `LC_ALL=C`) now selects Private-Git; any other failure leaves the session session-only (`repository_unresolvable`), and each new turn resolves the repository again, so fixing the cause (say, `safe.directory`) re-enables snapshots without a restart.
- **A turn missing from the undo history made `/undo` rewind two turns.** A turn with no `agent_end`, one whose finalize a shutdown cut short, or one whose file snapshot threw was never recorded, so `/undo` moved the session back past it and the turn before while restoring only the earlier turn's files, then said "Nothing to undo"; when both turns edited the same file, every `/undo` reported a conflict instead. Resuming a session whose last recorded turn is followed by more turns on the branch now adds those turns as session-only (`resumed_checkpoint_unavailable`), and a turn whose snapshot threw is recorded as session-only (`before_snapshot_failed`), so each `/undo` moves back one turn. Files of an unrecorded turn are still not restorable; undoing past it restores the earlier turn's files when they do not overlap, and reports a conflict when they do.
- **Git mode snapshotted its own store, and `/undo` deleted the store's objects.** When the store sat inside the repository (a home directory that is a Git repository, or `OMP_UNDO_REDO_STORE_DIR`/`OMP_UNDO_REDO_RUNTIME_DIR` set inside one, including `OMP_UNDO_REDO_RUNTIME_DIR=<repo>/runtime`, which makes the repository itself the store root), every snapshot captured the store's loose objects, refs and history files, so each turn's snapshot grew by the previous one's objects, and undoing a turn deleted objects its own checkpoint still needed: the before-commit went missing and redo failed. Private-Git already excluded the store through `info/exclude`. Git mode now leaves the store root, its `repos/` and the runtime root out of every snapshot (also when the repository's `HEAD` tracks them), and a restore leaves every path under them as it is, so undoing or redoing a checkpoint captured by an earlier version no longer touches the store either.
- **`/undo` could delete files outside the worktree through a Windows junction.** Git for Windows treats a junction (`mklink /J shared C:\x`) as a folder: the turn's snapshot captured `C:\x`'s files as `shared/…`, and undoing that turn deleted them in `C:\x`, past `git apply`'s "beyond a symbolic link" guard. A restore that would write, create or delete a path with a symlink or junction above it in the worktree is now refused before anything is written (check-only probes included): "Files sit under a symlink or junction, which undo never writes through; nothing was undone. Linked files: shared/keep.txt. Replace the link with a real folder to restore them: <link>". A turn that edited files through a junction that already existed is refused the same way, and stays refused until the link is replaced; the link points at the new "Undo or redo refused: files under a symlink or junction" steps in `docs/troubleshooting.md`. Capture is unchanged: a snapshot still holds the files a junction points at, which the README's "What gets stored" list now says.
- **A history file written by a newer version was refused whole.** A session-only checkpoint whose reason this version did not know (one a later release added) made the file fail validation, so the session reported "Undo/redo file history for this session could not be loaded" and lost every file checkpoint in it. Such a row now loads as an unavailable checkpoint (`resumed_checkpoint_unavailable`), and the rest of the history, file checkpoints included, loads as before. Resuming keeps the row's original reason in the file, so the newer version still shows it after an upgrade back; an undo, redo or new turn in this version saves it as `resumed_checkpoint_unavailable`.
- **The startup sweep of `runtime/` could delete a directory that was not a runtime directory.** A numerically named directory without a readable `runtime.json` (missing or corrupt) was deleted once it was 24 h old, so a configured runtime root shared with other files could lose them. Only a directory whose marker names the `omp-undo-redo/runtime` protocol is now ever reaped; everything else is left alone.
- **Startup deleted whatever already sat at `runtime/<pid>/`.** Each process removed the directory named after its own pid before writing its marker, whatever it held. It is now replaced only when it is a runtime directory an earlier process with the same pid left (its marker names the `omp-undo-redo/runtime` protocol); otherwise it is left alone and this process publishes no runtime action state, which is observational (logged as `runtime-dir-foreign` with `OMP_UNDO_REDO_DEBUG=1`). The directory is now built as `runtime/<pid>.<uuid>.tmp/` with its marker inside and renamed into place, and an old one is renamed aside before it is deleted (its `sessions/` first), so a process killed or failing mid-way never leaves `runtime/<pid>/` without a marker; such a directory would be skipped by every later process given that pid and never reaped. A marked `.tmp` leftover is reaped like `runtime/<pid>/`. Upgrading: 1.7.0 and earlier could leave an unmarked `runtime/<pid>/` after a crash or a partial shutdown, and reaped it after 24 h; it is now left alone, so delete any such directory by hand.
- **Containers sharing `~/.omp` could delete each other's live `runtime/<pid>/`.** A runtime directory was replaced by any process given the same pid, and the startup sweep probed its marker's pid in its own PID namespace, so a container (or the host) with the same hostname took over or reaped another namespace's directory whenever the pid numbers met, and that process's runtime action state, which is observational, went missing. The marker now records the runtime scope that owner leases use (boot and PID namespace on Linux), and only a same-host, same-scope directory is replaced or pid-probed. Another scope's, or one written by an earlier version without a scope, is left alone (`runtime-dir-foreign`) until both its marker and its directory are 24 h old, so a previous boot's leftovers are still reaped. Until then, a process whose pid matches such a directory publishes no runtime action state; that includes the first day after upgrading or after a Linux reboot.
- **A session left with `/new`, `/resume`, fork or handoff kept its snapshot index on disk until the process exited.** Its last turn handed its index lease back to the pool for the next turn to reuse, and releasing the session did not release it, so each session left in a Git or Private-Git workspace kept an index directory (`%TEMP%\omp-undo-redo-index-*`, about the size of the repository's own index) for the process's lifetime. Releasing a session now deletes its idle index; one still checked out by a running git is left to shutdown, as before. Resuming the session in the same process builds a fresh index on its first snapshot, as after a restart.
- **The README said checkpoint owners on another machine were kept forever.** Since 1.6.6, a lease from another host ID, hostname or runtime scope that has gone 7 days without a refresh is reaped, and the pending checkpoint refs it owns are deleted with it. The README now says so; the ref layout and lease rules moved to `docs/architecture.md`. The README also gained a "What gets stored and what isn't restored" section with the full built-in ignore list, and commands to restore files by hand after an interrupted undo or redo, which the warning asked for but the README never gave. Its advice (and `SECURITY.md`'s) to delete `<storeRoot>/repos` now says to close OMP first and that doing so deletes all undo file history.
- **`SECURITY.md` overstated four guarantees.** It said no snapshot-only object is ever written to the repository, but snapshotting runs Git LFS clean filters, which write LFS-tracked file contents to the repository's LFS storage (`.git/lfs/objects` by default); it said snapshots of non-Git folders expire after the retention window, but their LFS content in the store's `lfs/` stays until the store is evicted, normally once the folder is gone; it said the extension is tested with OMP 18.3.2, but tests run against a stand-in host and only type-check against OMP; and it did not mention the plaintext `checkpoint.patch` each undo or redo that attempts a file restore writes to the OS temp directory, which a crash or failed cleanup leaves behind until a start finds it older than 24 hours. It now states all four, and the README's 2-day deletion promise points to it for Git LFS content.

## [1.7.0] - 2026-10-12

### Added

- **`OMP_UNDO_REDO_DEBUG=1` logs every git command.** Failures were caught and turned into a generic notice, so a bug report carried nothing to diagnose. With the variable set to `1`, each git invocation appends one JSON line to `<storeRoot>/debug.log`: working directory, arguments, the environment overrides the extension sets, exit code, duration and up to 8 KiB of stderr; a turn whose recording failed logs its error there too (it previously went only to the console). Lines are written synchronously, so a process that dies right after a failure keeps them. Stdin and stdout (snapshot content) are never logged. The log is written outside any snapshot store, so a store that cannot be set up is logged too, and it is not rotated.

### Fixed

- **A refused undo/redo said "Worktree changed" without saying where.** It now names the files `git apply --check` refused ("Worktree changed; nothing was undone. Conflicting files: notes.md.", the first five, then "and N more"); the message is unchanged when git names none.
- **A Git repository whose snapshot store could not be set up reported a private snapshot repository.** The session-start notice and `/undo` both said "the private snapshot repository could not be initialized", which is Private-Git's store, in a Git project. Git mode now says "The snapshot store for this Git repository could not be initialized" (reason `store_unavailable`) and is retried at every turn as before. A history file holding a checkpoint with that reason is refused by earlier versions, as with any reason added since.
- **`/undo` reverted files someone else edited during the turn and said only "file snapshot restored".** A turn's restore patch is the difference between two whole-worktree snapshots, so a file saved in an editor (or written by a watcher, a formatter or another OMP process) while the agent ran was set back to its pre-turn content with no sign of it. Undo and redo now name every file they restored ("…file snapshot restored. Restored files: notes.md, src/app.ts.", the first five, then "and N more"), or say "No files changed."; the list leaves out paths the restore did not touch (ignored, unreadable, nested repositories). The README documents the hazard. Snapshots are unchanged: the patch still covers the whole worktree, since edits the agent makes through `bash`, `eval`, subagents or MCP tools cannot be told apart from anyone else's.
- **Undo and redo rewrote line endings under `core.autocrlf=true` (Git for Windows' default).** Snapshots went through `core.autocrlf`, which stores a CRLF file as an LF blob, and restores converted back on write: an LF file (`line1\nline2\n`) came back from `/undo` and `/redo` as `line1\r\nline2\r\n` while the notice said "file snapshot restored", and a turn that only changed a file's line endings recorded no change at all, so undoing it restored nothing. Snapshots and restores now run with `core.autocrlf=false` (in Git mode too; Private-Git stores already set it), so a file no text/eol attribute covers is stored and restored byte for byte. Files a `.gitattributes` text/eol rule covers are still normalized as that rule asks and written back as `git checkout` would, with the line ending `core.autocrlf` gave them before. The first snapshot of a session no longer borrows the repository's index stat data under `core.autocrlf` true or input, since those entries vouch for the converted blob rather than the bytes on disk; that snapshot re-hashes the checkout as before 1.6.6. Under `core.autocrlf=true`, CRLF files no longer share blobs with the repository, so the snapshot store holds its own copy of each one it captures. Checkpoints taken by earlier versions are restored through `core.autocrlf` as they were captured.
- **Several OMP processes starting at once on a new workspace left all but one without file undo for the whole session.** Processes setting up the same new snapshot store (several ACP sessions, parallel agents, two terminals opened together) contended for its `config.lock`; every one whose `git init` or `git config` lost gave up with "The private snapshot repository could not be initialized", and that result was cached until the process exited (in four simultaneous starts, three of four failed). A failed setup step is now retried with backoff (about 1.6 s in total), re-reading the store each time, and a store another process finished is taken as is. A process whose late `git init` ran after another's finished setup reapplies the config, since that `git init` reset a Private-Git store's `core.bare` and left it unusable. A store that is still unavailable is no longer cached: it is resolved again at the start of every turn, and once it succeeds the session's history is rebuilt with it (as on `/resume`) so that turn and later ones get file checkpoints.
- **Several OMP processes starting at once on a new non-Git workspace could still leave one without file undo (Windows).** Once the store was set up, each process rewrote the store's `info/exclude` through a temp file and a rename, and Windows fails a rename onto a file another process is replacing at that moment (`EPERM`); the loser fell back to session-only with "The private snapshot repository could not be initialized". The update is now retried with the same backoff as the store setup, re-reading the file each time, so it stops as soon as another process's write holds the entries. A read of `info/exclude` that failed for any reason other than the file being missing also counted as an empty file, and the rewrite then dropped the user's own entries; such a read is now retried instead.
- **The README said Git LFS content never reached the repository's `.git`.** It claimed the repository's own `.git` never holds snapshot objects. Snapshot Git objects do stay in the store, but `git add -A` runs clean filters, so Git LFS writes every LFS-tracked file a capture hashes to the repository's LFS storage (`.git/lfs/objects` by default), untracked never-staged files included. Nothing in the extension deletes them and neither does `git gc`; `git lfs prune` does, and can delete one that undo/redo of an LFS-tracked file still needs. The README now says so. Capture is unchanged: turning filters off would make the store keep full copies of every LFS-tracked file, and every session's first capture would re-read all of them.
- **A failed undo/redo emptied a Git LFS file.** `git apply` creates a file before running its smudge filter, so when Git LFS could not find an object (after `git lfs prune`) the file was left at 0 bytes and its current content was gone, while the rollback of the failed restore only reverted paths that were missing or held the target content. The rollback now also restores an emptied file from the snapshot it started from. That restore goes through the same smudge filter, so a file whose current version's object was pruned too stays empty. `apply --check` has already checked each such path against the snapshot, so an empty file there is apply's own write, or an empty original that restoring leaves unchanged.
- **An undo or redo cut short by a killed process left undo history stuck.** Files were patched first and the session moved afterwards, with nothing on disk recording the step in between, so a process killed (or a host that crashed) after the patch and before the new cursor was saved came back with files at the restored state and the cursor where it had been: the next `/undo` said "Worktree changed; nothing was undone" and `/redo` had nothing to redo. Each file restore now first writes `<store>/omp-undo-redo/history/.restore.<sessionHash>.json` and removes it once the cursor is saved. When the session is next loaded, a worktree the restore fully reached moves the cursor there (with a notice); one the restore never touched keeps it; one in between (apply killed halfway) keeps it and warns with the store path and both snapshot hashes so the files can be restored by hand. The load only checks files (`git apply --check` both ways), it never writes them. Session expiry deletes a leftover record.
- **A process running longer than 24 h lost its runtime action state when another OMP process started.** The startup sweep of `runtime/<pid>/` deleted a directory whose pid was alive and ours once its marker and its mtime were both over 24 h old, but a live process never refreshes that directory (session writes go to `sessions/`), so a long session's directory was removed and every later state write failed silently until the process exited. A pid that answers `kill(pid, 0)` is now never reaped; a recycled pid's directory goes once that process exits. Dead (`ESRCH`) and another user's (`EPERM`, after 24 h) pids are reaped as before.

### Security

- **An exported `GIT_DIR` or `GIT_WORK_TREE` decided what was snapshotted and restored.** Every git command inherited OMP's environment. With `GIT_DIR` exported for a bare dotfiles repository (`core.worktree=$HOME`), a session in an unrelated non-Git `~/proj` ran in Git mode with the home folder as its worktree: snapshots copied `.bashrc`, `secret.key` and everything else not ignored into the store, `/undo` restored across the whole home folder, and the Private-Git home-folder refusal never ran. An inherited `GIT_WORK_TREE`, which git hooks export, made a Git project resolve to that folder as its worktree (its checkpoints then fell back to session-only) and ran Private-Git's path-relative commands against the wrong folder. Git commands now start without git's repository-location variables (`git rev-parse --local-env-vars`, keeping `GIT_CONFIG_PARAMETERS`/`GIT_CONFIG_COUNT` as git does for other repositories), so the working directory alone picks the repository. An exported `GIT_DIR` no longer points OMP at another repository.

### Removed

- **Startup no longer reclaims the pre-1.6 store layout.** The 1.6.x boot cleanup is gone, along with the `purgeLegacyBlobStore` export. It deleted the blob-mode store (once untouched for 7 days) and the pre-1.5.1 `git-indexes` directory. Anyone upgrading straight from 1.5.x keeps those directories, and the blob-mode ones hold plaintext copies of workspace files. Nothing in 1.6 or later reads them. Close every 1.5.x OMP process first (deleting a live store loses its undo history), then remove them by hand. The store root is `~/.omp/omp-undo-redo` unless `OMP_UNDO_REDO_STORE_DIR` (or `OMP_UNDO_REDO_BLOB_DIR`) sets it, or `OMP_UNDO_REDO_RUNTIME_DIR` does without a store variable. Delete these entries in it: `blobs`, `trees`, `refs`, `locks`, `leases`, `journals`, `history`, `git-indexes`. Keep `repos/`, `runtime/` and `debug.log`, which are current data.

  ```bash
  cd ~/.omp/omp-undo-redo && rm -rf blobs trees refs locks leases journals history git-indexes
  ```

  ```powershell
  'blobs','trees','refs','locks','leases','journals','history','git-indexes' | ForEach-Object { Remove-Item -Recurse -Force (Join-Path "$HOME\.omp\omp-undo-redo" $_) -ErrorAction SilentlyContinue }
  ```

## [1.6.6] - 2026-10-10

### Fixed

- **Four different checkpoint failures shared one message.** A turn whose before-snapshot failed, whose before-snapshot was still running when the turn started, whose after-snapshot failed, or whose snapshot could not be saved as a ref all made `/undo` and `/redo` say "the file checkpoint could not be created". Each now names what failed and whether it was before or after the turn. The README no longer claims the variables are read once at load (the store root is read on use); the process environment cannot change from outside anyway, so behavior is unchanged.
- **Checkpoint owner leases from another host ID, hostname or boot were kept forever.** Startup cleanup reaps a lease, and the Git-mode checkpoint refs it owns, only when the lease names this machine (host ID, hostname, runtime scope) and its pid is dead. A lease that fails that match cannot be checked, so it was kept for good, along with any snapshot objects its refs pinned. That covered a regenerated `host-id` file, a renamed machine and, on Linux, every lease written before a reboot. Live owners now refresh their lease's mtime every hour, and a lease from another host that has gone untouched for 7 days is reaped like a dead one. An owner that slept past those 7 days while another host shared its store re-publishes its lease on its next refresh, but the checkpoints that host reaped stay gone.
- **Every 20 captures rewrote the whole snapshot store.** The capture-threshold trigger (and the shutdown one) ran a full `git prune` + `git gc`, which walks every object and repacks the entire store, so each run cost more as the store grew; a Git-mode store also re-pinned every snapshot-only object first. Captures only add objects, so these triggers now run `git gc --auto --prune=1.hour.ago` on a Private-Git store (with `gc.autoDetach=false` and git's default `gc.auto=6700` / `gc.autoPackLimit=50` pinned, so a global `gc.auto=0` cannot leave the store unpacked): git repacks only past those limits and then packs just the new loose objects unless the pack limit was hit. A Git-mode store cannot hand that decision to git (any repack must first re-pin its copies of borrowed objects), so it runs the pinned full gc only once it crosses the same limits; the pack each borrowing capture writes counts toward the 50. Garbage from deleted refs is reclaimed by the `gc-pending` mark's full gc at the next launch's sweep instead of within 20 captures.
- **Private-Git snapshotted a home directory, drive root or temp directory.** Starting OMP in a non-Git `C:\Users\<name>` made the first turn copy the whole profile (`.ssh`, `AppData`, documents) into plaintext objects of the private store, and a profile large enough to outrun the 120 s git timeout never finished a snapshot: every turn re-scanned the disk for up to 240 s and its first tool call waited 25 s. A non-Git home directory, any directory above it, a filesystem root and the OS temp directory now fall back to session-only with a notice that names the reason; their subfolders are unaffected, and Git mode is unchanged. A private store an earlier version created for one of them is no longer kept for as long as the directory exists: it is evicted once idle for 24 hours, with the usual 7-day trash window.
- **The first turn after `/new`, `/resume`, fork or handoff was recorded twice.** OMP emits no `session_start` for the session it switches to, so that session had no navigation until its first turn's finalize built one, and a session without a loadable history file (new, forked, session-only, or expired) rebuilt it from the branch, which already held that turn, before recording the turn again. The second `/undo` was then an empty step, and a `/redo` after it moved the conversation to the turn's end while its files stayed at the before-turn state. `session_switch` and `session_branch` now build the navigation of the session switched to, before any turn, and a navigation that a finalize still has to build rebuilds the branch only up to the turn's start. This also fixes a `/tree` move ignored after `/resume`: redo entries stored by an earlier process survived it, so a later `/redo` jumped back and restored that turn's files.
- **A finished subagent broke the main session's undo state.** OMP runs every subagent (the `task` tool, eval `agent()`, `/tan`) in the same process with its own copy of the extension, and the copies collided. A subagent's shutdown released every index lease of the process (on Windows the copies share module state), including the main session's pooled or in-use one, so its next snapshot re-hashed the whole worktree. Each copy also wiped `runtime/<pid>/` when it loaded and again at shutdown, after which the main session's action state was never written again. And every subagent session captured its own snapshots and history (a full re-hash each, since leases are per session, plus up to 25 s of waiting per tool call) that no one could ever `/undo`, and ran the boot and shutdown store sweeps again (one `git config` per store each). A subagent's copy (`ctx.agent.kind === "sub"`) now captures nothing, writes no history, joins no runtime directory, refuses `/undo` and `/redo` (a subagent prompt starting with one runs it), and leaves boot and shutdown housekeeping to the main session's copy: boot housekeeping now starts with a copy's first main-session event, or 2 s after load if no session event arrived. Each copy releases only the leases of the sessions it captured, and `runtime/<pid>/` keeps its documented path but is shared by the process's copies under one runtime ID: the first prepares it, each removes only its own session files, and the last removes it. The session header's `parentSession` does not identify subagents: handoff, fork, branch, and a main session that moves to a sibling file because another writer holds its own all set it. Hosts without `ctx.agent` still checkpoint subagent sessions, but no longer lose the main session's leases or runtime state. The gc queue described as process-wide in 1.6.5 is per copy; subagent copies never feed it.
- **Snapshot contents orphaned in a pack were never deleted when their gc was missed.** `git prune` deletes only loose objects, so objects a deleted ref left inside a pack need a `git gc`, and every gc trigger lived in process memory: the 20-capture counter (restarted by every process), the shutdown gc (cut short by the host's exit), and an expiry that deleted refs in this very process. Refs dropped by redo invalidation, a discarded capture, a failed after-snapshot or stale-owner cleanup triggered no gc at all. A store whose gc never ran kept the data indefinitely (one store with zero refs held a 1.12 GiB pack for 41 days). Every store-ref deletion now first writes `<store>/omp-undo-redo/gc-pending`; a gc claims it (`gc-pending.running`) before reading refs and deletes the claim only once it succeeds, so a deletion during the gc marks the store anew and a failed or killed gc leaves it marked. A gc never claims over an existing claim (a killed gc's, or another process's running gc, which could drop it after missing the newer deletion): the mark then stays for the next launch. The boot sweep, which now also runs with `OMP_UNDO_REDO_RETENTION_DAYS=0` (expiring nothing), gcs every store that is marked, holds a cruft pack, or holds objects but no ref (stores orphaned before this release). Garbage younger than the hour-long prune window still waits for a later launch.
- **One locked file switched off file checkpoints (Windows).** `git add -A --ignore-errors` exits 1 on a file it cannot read, such as a database a running app holds open exclusively, and the snapshot treated that as fatal: every turn fell back to session-only for as long as the lock was held, and `/undo` said only "the file checkpoint could not be created". Unreadable files are now left out of the snapshot (named in its commit message, like a nested repository with no commit), restores leave them as they are on disk instead of deleting or rewriting them from a stale entry, and undo/redo names them: "…file snapshot restored, but files Git could not read when the snapshot was taken (locked by another process or no read permission) were left as they are: app.db." Any other `git add` error still fails the snapshot. Private-Git's built-in ignore list now also covers `.vs`, `.idea`, `__pycache__`, `.venv` and `.gradle`; `bin` and `obj` stay captured, since many projects keep source there.
- **An aggressive prune in the repository could break Git-mode checkpoints** ([#104](https://github.com/Baylar55/omp-undo-redo/issues/104)). Each capture copies into the snapshot store what the repository's `HEAD` does not reach (content of a reset or amended commit), but the store's own gc dropped every copy the repository still held: `git prune` deletes loose objects any pack holds, the alternates' packs included, and `git gc` repacks with `-l`, which leaves borrowed objects out. After the next store gc, `git reflog expire --expire=now --all && git gc --prune=now` (or `git filter-repo`, BFG) in the repository deleted the last copy and `/undo` reported a restore failure; 1.6.4, which kept snapshot refs in the repository, was not affected. Before every gc of a Git-mode store, every object the store's snapshots reach and `HEAD` does not is now packed into one kept pack (`objects/pack/pack-<hash>.keep`), and the previous one is unkept only once the new one exists, so the same gc still reclaims expired snapshots. Content `HEAD` reached at capture is now copied too once a store gc finds `HEAD` no longer reaching it. History rewritten and pruned in one run before that gc (`git filter-repo`) is still lost, as documented.
- **Shutdown overran OMP's 2 s `session_shutdown` cap and skipped its cleanup.** OMP gives the handler 2 s and then exits, but shutdown first waited, with no limit, for any in-flight retention expiry, then up to 5 s for every tracked operation, background `git gc` and retention sweeps included, and then ran its git steps (checkpoint release, owner-lease check) with no limit of their own. A running gc, a slow expiry or a hung git command therefore cut off the release of the session's index leases (`%TEMP%\omp-undo-redo-index-*`, kept until the 24 h boot sweep), the runtime directory and the owner lease, along with the shutdown gc. Shutdown now removes idle index leases and the runtime directory first, releases its checkpoints, waits at most 1 s and only for in-flight captures and finalizes, then releases the remaining leases and the owner lease, all within 1.5 s; when that runs out, the remaining index leases are removed anyway and the rest finishes in the background. The expiry wait, eviction and shutdown gc run detached, after the turn work, sweeps and gcs still running.
- **The first snapshot of every process and session re-hashed every tracked file.** Index leases are per session and in memory, so the first before-snapshot after each launch, `/new`, `/resume`, fork or handoff (and any reseed after HEAD moved) built its index with `read-tree HEAD`, which holds no stat data: `add -A` then read and hashed the whole checkout (10k files / 343 MB: about 3 s vs 0.3 s on Windows). A fresh index is now seeded from a copy of the repository's own index with `read-tree --reset HEAD`, which keeps stat data only for entries whose blob `HEAD` holds, so the snapshot is the same tree and only changed files are re-hashed. The copy's mtime is set just below the original's so git's racy-clean check still covers files modified in the same tick as the index write. A conflicted or partially staged index still seeds this way; skip-worktree and assume-unchanged entries (which `add -A` would skip) and a split index (reading a copy of it refreshes the mtime of its shared part in `.git`) fall back to the previous full re-hash. A tracked file that another process holds locked but that still matches `HEAD` is now captured from that stat data instead of being left out of the snapshot as unreadable.
- **Snapshots wrote files into the repository's `.git` when it enables `core.splitIndex`.** Every snapshot, reused-index normalization and restore probe builds a temporary index, and with `core.splitIndex=true` git wrote each one's shared part as a new `.git/sharedindex.<hash>`, which piled up there until git's own expiry (two weeks by default) removed it. Every git command on a temporary index now runs with `-c core.splitIndex=false`, so temporary indexes are written whole and `.git` is left alone; the repository's own index keeps its setting.
- **`OMP_UNDO_REDO_RETENTION_DAYS=0.5` kept history forever.** The value was read with `parseInt`, so `0.5` became `0` (age-based expiration off), `1.5` became `1` and `7days` became `7`. It is now read as a number: fractions are honored (`0.5` is 12 hours), and a value that is not a non-negative number falls back to the default of 2 days.
- **A configured store or runtime root had its permissions set to `0700`.** The snapshot store re-moded its root, and the runtime state its root, on every start, including a root set through `OMP_UNDO_REDO_STORE_DIR` / `OMP_UNDO_REDO_BLOB_DIR` or `OMP_UNDO_REDO_RUNTIME_DIR` (which, without a store variable, also places the store). Pointed at a shared directory, such as `/tmp` when running as root in a container, that removed every other user's access to it. Only the default roots under `~/.omp/omp-undo-redo` are re-moded now; `<storeRoot>/repos`, which holds every snapshot and history file, and `<runtimeRoot>/<pid>` stay owner-only. The README now documents `OMP_UNDO_REDO_RUNTIME_DIR` and how it moves the store.
- **`core.safecrlf=true` switched off file checkpoints, and `core.autocrlf` buffered one warning per file.** A snapshot's `git add -A` honored the repository's `core.safecrlf`: set to `true`, it aborted on the first file whose line endings `core.autocrlf` would convert, so every turn fell back to session-only; left at the default, it printed one warning line per such file, all held in memory. Snapshots now add with `-c core.safecrlf=false`; the blobs written, and so the snapshot trees, are unchanged.
- **Every undo and redo held both snapshot trees' full listings in memory.** Finding nested repositories and unreadable files read `git ls-tree -r` of both snapshots into one string each and then split it, a transient cost that grew with the number of files in the repository. The listings are now scanned as git streams them and only the matching entries are kept.
- **A session left with `/new`, `/resume`, fork or handoff kept its runtime action state.** Its projection (a copy of its whole checkpoint list) stayed in memory, and its `runtime/<pid>/sessions/<hash>.json` on disk, until the process exited. Both are dropped when the session is released; resuming it publishes them again.

### Security

- **A `taskkill.exe` or `git.exe` in the workspace could run instead of the real one (Windows, Node hosts).** Node's `spawn` of a bare name looks in the child's working directory before `PATH`, so a timed-out git ran a `taskkill.exe` from OMP's working directory, and when the direct-`git.exe` probe fell back to the launcher (MSYS2/Cygwin git, an unusual install) every git call ran a `git.exe` from the workspace root. A cloned repository could ship either. `taskkill` is now started as `%SystemRoot%\System32\taskkill.exe` and `git` by the absolute path found in the `PATH` directories (`git.com`, then `git.exe`, as before); relative `PATH` entries are skipped. Bun hosts (OMP) were not affected.

## [1.6.5] - 2026-10-05

**Not downgrade-safe.** 1.6.4 and earlier cannot read a history file that 1.6.5 or later has loaded or saved (schema 3). In a Git repository, 1.6.5's first session start also moves every earlier snapshot and history file out of the repository into the snapshot store, where 1.6.4 does not look. After a rollback those sessions resume without file undo; files in the worktree are not touched.

### Fixed

- **A snapshot store whose `git gc` never finished leaked a temp pack per attempt and never deleted expired snapshots** ([#101](https://github.com/Baylar55/omp-undo-redo/issues/101), reported by @HellCatVN). `git gc` prunes only after it repacks. A repack that outran the 15-minute ceiling was force-killed (on Windows `taskkill /F` gives git no chance to delete its temp files), as was one cut off by a closed terminal, so its prune never ran: each attempt left its partial `objects/pack/tmp_pack_*` behind, and because the gc counter restarts with every process, the attempts kept coming (126 files / 456 GB on one machine, with `packs: 0`). Expired sessions' snapshot contents (`.env`, keys) stayed on disk too. Every gc now runs `git prune --expire=1.hour.ago` first. It needs no repack, so it finishes where gc cannot, and it deletes unreferenced objects and `tmp_*` files older than the window, with the same rules gc's own prune step uses. If the prune itself fails to run, the gc is skipped, because it would fail the same way. A repack too slow to finish still repeats on every trigger, but it no longer leaves anything behind.
- **Every turn spawned three git processes it did not need.** The before-snapshot re-resolved the repository with `rev-parse` although the session's backend already holds it (and the history only keeps checkpoints whose repository equals that one), and each reused-index snapshot checked the HEAD baseline both before and after building the tree, where only the final check guards correctness. The before-snapshot now takes the backend's repository (a `stat` still reports a removed git dir as "not a Git repository"), and the baseline is checked once, after `write-tree`; the cost is that a turn which moved HEAD runs one wasted incremental pass on the stale index before reseeding. The boot and shutdown sweeps read a store's source path with one `git config --get-regexp` instead of up to two `--get` calls.
- **On Windows every git call started two processes.** `git` on `PATH` is usually Git for Windows' launcher (`Git\cmd\git.exe`), which sets up the environment and then starts the real `git.exe`. The runner now probes the launcher once per process (`git --exec-path`, with trace2 reporting the `PATH`, `HOME`, `MSYSTEM`, `PLINK_PROTOCOL` and `MSYS` the real `git.exe` received) and from then on starts `<exec-path>\git.exe` directly with that environment. That is the binary of the same installation the `PATH` git resolves to, and the one git itself runs for its own subcommands; hooks, filters and alias shells see the same environment as before. An unexpected probe result (failure, missing trace2 `envVars` support, a `PATH` that does not end with the inherited one, no `git.exe` in the exec-path) keeps the launcher. Roughly 20 ms less per git call on the test machine.
- **A turn that moved HEAD (commit, checkout, reset) cost two full worktree re-hashes.** The after-snapshot's retained index no longer matched HEAD, so it was dropped and a fresh snapshot taken, but that fresh snapshot's index was discarded too: the next turn's before-snapshot found no pooled index and re-hashed everything again from `read-tree HEAD`. The fallback after-snapshot now keeps its index and returns it to the pool, so the next turn reuses its stat cache. A lease released meanwhile (shutdown) is still not revived.
- **Every untracked file was re-hashed on each reused-index snapshot in a repository with commits.** The retained alternate index was normalized with `diff-index --diff-filter=ADT` against HEAD, so every untracked (non-ignored) file showed as `A`, `reset` dropped it from the index, and `add -A` read and hashed it again: on both the before- and after-snapshot of every turn. Normalization now resets only `D`/`T` entries and added gitlinks, so untracked files keep their stat cache. The two cases `A` covered are handled explicitly: an untracked path that became ignored after it was staged is pruned (ignored paths HEAD tracks stay, as in a fresh snapshot), and an untracked nested repository whose `.git` was later removed has its gitlink reset, since `add -A` would otherwise keep the stale gitlink and leave the folder's files, and any edit to them, out of every snapshot. That gitlink fix also applies to unborn-HEAD sessions, which had the bug already.
- **Startup could run one full `git gc` per snapshot store at the same time.** The retention sweep expires stores one by one, but each expiry started its store's gc in the background without waiting, so a launch with many expired stores ran that many repacks at once (each allowed 15 minutes), with matching CPU, memory and disk spikes. Every gc trigger (retention sweep, capture threshold, shutdown) now goes through one process-wide queue, so at most one gc runs at a time. A failed gc still does not block the ones queued behind it.
- **A large workspace could stay without file checkpoints indefinitely.** When the before-snapshot finished after a tool call had given up waiting for it (25 s, `toolCallDeadlineMs`), the turn correctly became session-only, but discarding the snapshot also deleted its warmed index lease. The next turn re-hashed the whole workspace from an empty index, overran again, and the cycle repeated: no checkpoint, a full re-hash and a 25 s wait on the first tool call every turn. This path now deletes only the before-ref and returns the index to the pool, so the next turn reuses the stat cache (its baseline is still re-checked on reuse).
- **`agent_end` could hit OMP's 30 s handler timeout** (`handler timed out after 30000ms`). Only the wait for the before-snapshot was bounded; once it settled, the after-snapshot and history write ran inside the handler with no limit, which a large workspace on Windows can exceed. `agent_end` now returns after at most 25 s (`finalizeDeadlineMs`); the finalize keeps running in the background and `/undo`/`/redo` still wait for it, as they already did for an overrunning capture.
- **Sessions left via `/new`, `/resume`, fork or handoff stayed active for the process's lifetime.** Only `session_shutdown` cleared `navigations` and `explicitActiveHashes`, so every session switched away from kept its navigation in memory, had its `.active.<hash>` marker refreshed every 10 minutes, and was skipped by every local and foreign retention sweep. After a switch, the source session is now released once its deferred finalize, initialization and in-flight capture have settled (so its last turn still lands in its persisted history): its navigation is suspended, its unowned pending checkpoint released, and it leaves the active set. Resuming it reloads its history from disk, as after a restart. A same-session reload is not a release, and a switch whose source was clobbered by an interleaved navigation releases nothing.
- **A snapshot store left half-initialized by a crash or a held `config.lock` was trusted forever.** `git init` writes HEAD before the `git config` calls that follow it (11 for a Private-Git store, 3 for a Git-mode store), and older gits also write HEAD before `git init`'s own config and `objects/`. A store counted as initialized as soon as HEAD existed, so every later launch used it as it was. A Private-Git store that never got `core.bare=false` made `git rev-parse --show-toplevel` fail ("this operation must be run in a work tree"), so every turn of that workspace was recorded session-only ("the working directory is not a Git repository"). A store that never got `core.worktree` (Private-Git) or `omp-undo-redo.commondir` (Git mode), the keys the retention and eviction sweeps read to find its workspace or repository, was skipped by both sweeps and never expired. A store now also needs its last config key and an `objects/` directory; one missing them whose config, HEAD and `config.lock` have sat untouched for 10 s is completed on the next launch: a `config.lock` that old is debris from a killed git (git never removes it) and is deleted, the config calls are redone, and `git init` is repeated only when it never reached `objects/`, because a second one resets `core.bare`. The wait leaves alone a store another launch is still setting up, which finishing concurrently would make collide on `config.lock` and fall back to session-only; such a store also no longer gets the per-launch `core.sharedRepository` write, which collided the same way. A store that already existed and still cannot be completed is used as found, as before, and retried on the next launch; a new store whose setup fails is still session-only. The eviction sweep now also evicts, to the usual `.evicted-<ts>` trash, an unfinished store idle for 24 h that holds no refs, so one whose workspace is never reopened no longer stays forever; an unfinished Git-mode store that already holds snapshots is still kept until its repository is reopened. Whether setup finished is read from the store's config file, so a finished store pays no extra git process per launch.
- **A long session saved history that `load()` then refused, silently losing it on resume.** `load()` rejects history files over 4 MiB but `save()` had no cap, so once the checkpoint list outgrew it every save succeeded and the next resume came back session-only. `save()` now stays under the cap: it drops the checkpoints older than the current one first, then the newest redo entries, and never the checkpoint at `currentIndex`. Dropped checkpoints' refs stay until the session expires. A file already over the cap still fails to load (the resume warning is unchanged) until the next save replaces it. History schema is now 3: git checkpoints no longer store a full `repository` object (four absolute paths per row) that `load()` overwrote anyway; schema 1 and 2 files still load and are rewritten as 3. Older versions of the extension cannot read schema 3 files.
- **A history JSON that could not be parsed never expired.** The retention sweep skipped any `<hash>.json` that failed to read or parse, was not an object, or had an unparseable `lastAccessedAt`, so its snapshot refs (and their contents, including `.env` files) stayed forever. Such files now age by file mtime, as a missing `lastAccessedAt` already did. A file that cannot be stat'ed is still kept.
- **History refs with no `<hash>.json` were never expired.** The retention sweep discovered sessions only through their history JSON, so refs left by a crash, a failed save, or a `save()` with zero checkpoints stayed forever, keeping their snapshot contents (including `.env` files) alive. The sweep now lists `refs/omp-undo-redo/history/` once and groups it by session; a session with no JSON has its refs deleted when every ref's snapshot commit is older than the retention window, it is not active, and its heartbeat is stale. A newer ref, an undated ref, a malformed listing line, or an unusable listing keeps them. The single listing replaces the sweep's per-session `for-each-ref` calls (`load()` still lists one session's refs).
- **`git gc --prune=now` could delete another process's in-flight objects in a Private-Git store.** The store is keyed only by `sha256(cwd)`, so two OMP processes in the same folder share it, and the in-process `pendingCaptures` check cannot see the other process or any finalize/restore. The capture-threshold and shutdown gcs now prune with `--prune=1.hour.ago` like the retention sweep; the removed `capturePrune` special case was the only `now` path. Unreferenced objects are reclaimed up to an hour later.
- **Retention sweep could delete a history that was just saved.** When a session's expiration tombstone existed, the sweep removed `<hash>.json` without checking the active set or the cross-process heartbeat, and `save()` wrote the JSON before clearing the tombstone. A session resumed after expiry could lose its first new turns to a sweep landing between the write and the clear, leaving neither JSON nor tombstone. `save()` now beats the heartbeat, clears the tombstone, and writes the JSON last; the sweep skips a tombstoned history whose session is active or has a fresh heartbeat, and re-checks the tombstone immediately before the `rm`. The residual window is a single syscall wide; the normal expiry path's final `rm` is not re-checked after `update-ref` and is unchanged.
- **A turn whose finalize outlived a `/new` or `/resume` was recorded in the wrong session.** A capture that overran its deadline deferred `finalizeTurn`, which re-read the session id from the live session manager. After a session switch it released or wrote session A's checkpoint into session B's history and pointed `navigations[A]` at B's navigation. The id captured when the turn ended is now passed through and the navigation is looked up by that id; if it is gone and the live session is a different one, the checkpoint is released instead of recorded.
- **Git-mode snapshots were exported by all-refs operations.** Snapshot refs lived under `refs/omp-undo-redo/` in the user's repository, so `git push --mirror`, `git clone --mirror` and `git bundle create --all` shipped every snapshot — including untracked, non-ignored files such as `.env.local` — and `git log --all` listed them. Git-mode snapshots now live in a bare snapshot store, `<storeRoot>/repos/<sha256(commonDir)>.git`: snapshot commands still run against the user's repository (HEAD, config, ignore rules), but objects are written to the store through `GIT_OBJECT_DIRECTORY`, the user's objects are borrowed through `GIT_ALTERNATE_OBJECT_DIRECTORIES`, and refs, history files and owner leases are written only to the store. Each capture copies into the store the snapshot objects the user's `HEAD` does not reach, so the user's normal `git gc` cannot break a checkpoint within the default 2-day retention; content `HEAD` reached at capture stays shared, so capture never copies the repository. Unlike the in-repository refs, the copies do not survive an aggressive prune: the store's own gc drops a copy while the repository still holds the object, so `reflog expire --expire=now` + `gc --prune=now` (or `git filter-repo`) within the retention window can break checkpoints that need it. A capture whose runner is not bound to a store fails closed (session-only) instead of falling back to the repository. On the first session start in a repository, snapshots left by earlier versions are moved: objects only they reach are packed into the store, their refs are recreated there and deleted from the repository, and `.git/omp-undo-redo/` moves with them, so resumable history survives the upgrade. Git stores get the private repositories' retention sweep, capture-threshold `git gc` (with `--prune=1.hour.ago`, since processes in the same repository share the store) and eviction once the repository is gone; the repository's `.git` no longer grows from snapshots, and store refs are no longer bound by the repository path's Windows MAX_PATH budget.
- **Private-Git snapshots (`.env`, keys) outlived the retention window.** Expiry ran only for the repository of a session being opened, and deleting its refs did not delete the objects: `git gc` ran only after 20 captures or at shutdown when captures were due. A workspace that still existed but was never reopened kept its snapshots in `<storeRoot>/repos/<hash>.git` forever, and a reopened workspace with no new capture kept its expired objects. The first session start of each process now sweeps every private repository with the same liveness guards (local active set, cross-process heartbeats), and any private repository that lost refs gets a background `git gc --prune=1.hour.ago`; the hour spares objects a concurrent capture has written but not yet referenced. Cruft packs left inside that window are reclaimed by the next sweep.
- **A failed restore could leave files deleted.** `git apply` without an index deletes every path it modifies before writing any of them, so a write failure (file locked by an editor or antivirus, full disk, the 10-minute timeout kill) left those paths missing and returned `failed` with no rollback. A failed apply now rolls back through a scratch index seeded from the source snapshot: paths apply removed are checked out again, paths it already wrote (content equal to the target blob) are reverted, and files it created are removed. A path holding any other content, such as an edit outside the patch hunks, is left untouched.
- **Two overlapping turns could share one alternate index file.** The persistent index lease stayed published for reuse while the previous turn's after-snapshot was still running, and a turn starting meanwhile only waited on in-flight captures, not finalizations. Both runs then drove `add -A`, `reset --pathspec-from-file` and `write-tree` against the same `GIT_INDEX_FILE`, so the next turn's before-snapshot could miss new files or resurrect deleted ones, and undo would restore a wrong baseline and still report success. A lease is now checked out for the whole before→after span and returned to the idle pool only when the after-snapshot succeeds; a turn that starts while it is checked out seeds its own index (one cold `add -A`). Leases checked out at shutdown are released with the idle ones.

## [1.6.4] - 2026-09-28

### Fixed

- **A slow before-snapshot could absorb the turn's own edits and undo reported success.** `before_agent_start` stops waiting for the before-snapshot after 3 s so the prompt is not held, but the capture kept reading the worktree while the agent's first tools ran. A cold capture (large Git repository, first Private-Git capture of a process) could therefore snapshot the agent's edits as the pre-turn baseline, and `/undo` "restored" them with "file snapshot restored" — uncommitted content the turn overwrote was lost. Every tool call now waits (up to 25 s, under the host's 30 s `tool_call` cap) for the turn's before-snapshot; if it is still running when a tool is released, the snapshot is discarded and the turn is recorded session-only, so undo reports that files were not restored instead of restoring a wrong baseline.
- **Undo deleted pre-existing ignored files that the turn un-ignored.** Snapshots omit ignored paths, so when a turn removed an ignore rule (e.g. rewrote `.gitignore` without `.env`), the untouched `.env` appeared only in the after-snapshot and `/undo` deleted it as a file the turn had created; once the redo tail was discarded the content was unrecoverable. Restores now evaluate each tree's own ignore rules (`check-ignore --no-index` against that tree's `.gitignore` files) and leave alone any path absent from a snapshot because that snapshot ignored it: no deletion on undo, no "already exists" collision on redo. Restores that change no `.gitignore` pay one extra `diff-tree`.
- **Git timeouts did nothing on Windows.** `git` on `PATH` is the Git for Windows launcher (`Git\cmd\git.exe`), which runs the real `mingw64\bin\git.exe` with inherited pipes; `kill()` ended only the launcher, the pipes stayed open, and `close` never fired. The 120 s / 10 min deadlines therefore never settled a wedged git: `/undo` and `/redo` answered "still being captured" forever and an orphaned `git apply` could keep writing to the worktree. Timeouts now kill the whole tree on Windows (`taskkill /T /F`, issued while the launcher is still alive so the tree is walkable), and on every platform the runner destroys the child's stdio once it has exited after the force-kill, so a surviving descendant (hook, alias shell) can no longer hold the result open.
- **Eviction deleted live history for workspaces whose path contains `#` or `;`.** Git writes such `core.worktree` values quoted with doubled backslashes (`worktree = "C:\\…\\C# Projects"`), and the eviction sweep read the raw config line, so the workspace `stat` always failed with ENOENT. Once idle 24 h, the private repo of a live workspace (`C# Projects`, `F# app`, `Music #2`) was renamed to `.evicted-<ts>` by any OMP boot or shutdown, resume fell back to session-only, and the bytes were purged 7 days later. The sweep now reads the value through `git config --file <gitDir>/config --get core.worktree` and skips the repo when that fails.
- **`/undo` issued mid-stream could undo the previous turn instead of the current one.** The host runs commands during streaming, and the handler read the capture/finalize guards before waiting for idle, when the current turn's finalize was not registered yet. Once the host's per-handler cap let idle resolve with the finalize still running, undo navigated a history missing that turn: it undid the earlier turn, the late `recordTurnEnd` then dropped that undo's redo, and session and worktree drifted apart. The guards are now read after the idle wait.
- **Undo to a user or custom message hung for 30 s and destroyed its own redo.** Hosts never leave the leaf on a user message or a (non-skill) `custom_message`: they land on its parent. The own-navigation check compared the `session_tree` event against the requested target, so the undo's own event looked foreign, queued a redo invalidation behind the running undo, and deadlocked until the host's per-handler cap; the invalidation then spliced off the just-undone checkpoint and released its refs. Every resumed session without usable history hit this (reconstructed checkpoints target the prompt), as did any live turn started on a `custom_message` (e.g. `pi.sendMessage` while idle). The check now also accepts the target's parent for those entry types.
- **Git-mode file undo failed on Windows once the repository path exceeded about 79 characters.** v2 checkpoint refs (`v2/<uuid>/<sha256>/<uuid>/before`) produced a 177-character `.git\refs\…\before.lock` path, so `update-ref` hit MAX_PATH, the turn was recorded without a file checkpoint, and the user only found out at `/undo`. Paths such as `C:\Users\first.last\OneDrive - Company\Documents\Projects\…` were affected. v2 refs now omit the session hash and use 16-hex checkpoint ids (`v2/<ownerId>/<id>/before`), and history refs use the same ids. The limits are now about 164 characters for capture and about 131 for resumable history (measured with Git for Windows 2.52). `core.longpaths` is intentionally not forced: a ref written past MAX_PATH is invisible to the user's own Git, whose `gc` would prune the snapshot and then make `for-each-ref` fail on the dangling ref. No migration is needed. Old-layout v2 refs are still reaped, and stored histories keep their existing refs.
- **Undo claimed "file snapshot restored" for changes inside submodules and nested repositories.** `git add -A` records a submodule or committed nested repository as a gitlink (its HEAD commit only), and `git apply` without an index skips gitlink hunks, so a turn's uncommitted edits — or commits — inside `mod/` or `app/` were never restored while the message reported success. Restores now read the gitlinks of both snapshots and report them: "…file snapshot restored, but files inside nested Git repositories are outside the snapshot and were not restored: mod." (warning level). A nested repository with no commit (`git init` in a subfolder, common when Private-Git snapshots `~/projects`) made every `git add -A` fail, silently disabling file capture for the whole workspace; it is now left out of the snapshot, named in the snapshot commit message, and reported the same way. Any other `add` error still fails the snapshot.

## [1.6.3] - 2026-09-22

### Fixed

- **One session-only turn no longer destroys the whole session's file history.** `recordTurnEnd` rewrote _every_ earlier Git checkpoint to `file_history_gap` and released its refs, irreversibly — on a trigger as cheap as a turn starting while the previous turn's capture was still in flight, a transient git failure, a timeout, or an invalid HEAD. A session-only turn no longer converts anything. The one genuinely unrestorable case is now detected where it happens instead of guessed at: when a turn's finalize is deferred past the next turn's start, its after-snapshot also contains that turn's edits (restoring from it would revert two turns while moving one session boundary), so that turn — and only that turn — is recorded as `file_history_gap` and its refs released together. Checkpoints on either side of a gap stay restorable: `applyCheckpoint` patches instead of checking out, so an un-snapshotted turn's edits survive when they are disjoint and produce a `conflict` instead of being clobbered when they are not.

### Performance

- **Unborn HEAD re-hashed the whole workspace twice per turn.** The index lease was retained only when `HEAD^{tree}` resolved, and a Private-Git repository never commits to `HEAD`, so every non-Git workspace (and every Git repository before its first commit) took the cold path forever: a fresh empty index plus a full `git add -A` for both the before- and after-snapshot, with no stat cache. Unborn HEAD now normalizes against the seeding snapshot's own tree, keeps the lease until `HEAD` is born, and prunes newly ignored index entries (`ls-files --cached --ignored` + `update-index --force-remove`) so reused-index trees still match a fresh `read-tree --empty` + `add -A`. Measured on a 4,000-file workspace: ~2.9 s per snapshot before, ~0.6 s after.

## [1.6.2] - 2026-09-08

### Fixed

- **`git gc --prune=now` ran against the user's own repository.** `isPrivateRepository()` scanned the same map `resolveBackend()` populates with the user's repository, so every Git-mode checkpoint counted as private and 20 before-captures triggered `gc --prune=now` with `GIT_DIR` pointing at the workspace's `.git` — pruning unreachable objects with no grace period (a concurrent rebase, another agent, or `fsck --lost-found` recovery could lose objects) and repacking a repository the extension does not own. Ownership is now stamped at construction (`GitRepository.private`, set only by `ensurePrivateGitRepository`) and required by both the capture-threshold trigger and the shutdown sweep.
- **User diff configuration silently killed all file restoration.** The restore patch was generated with the user's presentation config in effect, so `diff.noprefix` (widely recommended in dotfile guides), `diff.external`, `color.diff=always`, `diff.submodule=log`, `diff.context=0`, `diff.relative` or `apply.whitespace=error` each made `git apply` reject the patch — reported as "Worktree changed; nothing was undone" on every `/undo`, forever, on that machine. The diff now pins `--no-color --no-ext-diff --no-textconv --submodule=short -U3 --src-prefix=a/ --dst-prefix=b/` and both applies pass `--whitespace=nowarn`.
- **A failed patch is no longer blamed on the worktree.** When `apply --check` fails, the worktree is compared against the source snapshot through an index the probe seeds itself (the repository's own index is never written in Private-Git mode, and a user's staged changes are not worktree drift), including untracked collisions. A clean worktree now reports a restore failure instead of a phantom conflict.
- **A single hung git child no longer disables capture and `/undo`//`redo` permanently.** `runGit` armed its deadline only when a caller passed `timeoutMs`, and no capture or apply invocation did: a child that never exited (stalled network mount, AV handle, contended `.git` lock) left the capture unsettled for the process lifetime, so `/undo` answered "still being captured" forever and every later turn skipped its capture. Every invocation now has a 120 s default ceiling, with 10 min for restores and 15 min for private-repo `gc`; a timeout degrades the turn to session-only and the next turn retries.
- **A restore killed by its deadline is never reported as applied.** A killed `git diff` exits 1, which is also `--exit-code`'s "there were differences", so the truncated patch `--output` had already written was applied and reported as a complete restore.
- **Turns skipped by the in-flight-capture guard were recorded nowhere.** A turn starting while the previous turn's capture was still in flight produced no checkpoint at all: its boundary vanished, one `/undo` reverted two turns of file changes while moving one session boundary, and `/redo` could restore one turn's files at another turn's session leaf. The guard now records a session-only boundary (which also raises the existing file-history-gap barrier), `agent_end` prefers the current turn's boundary over an alien in-flight capture, and a turn's finalize waits for the previous turn's so recorded order matches turn order.
- **Restores from a subdirectory only restored that subdirectory.** `git apply` ignores patched paths outside its working directory, so a session started in a subdirectory of a repository restored just that subtree and still reported success. Git-mode runners are now rooted at the worktree.
- **Git runners and index leases isolated between linked worktrees.** Linked worktrees share `repository.commonDir`, so caching git-mode runners by commonDir caused a session in a linked worktree to execute git operations inside the main worktree's directory. Cached runners and persistent alternate index leases are now keyed by `repository.worktree`.

### Changed

- **Restored Node.js >=20 compatibility.** Reverted the v1.6.1 Node 22 engine requirement (`engines.node: ">=20"`), polyfilling `Promise.withResolvers` transparently on Node 20 runtimes so users on Node 20 LTS are not locked out while Node 22+ continues to use the native V8 implementation.

### Security

- **Private snapshot store is created owner-only.** `<storeRoot>` and `<storeRoot>/repos` were created with the process umask (0755 by default) and git then wrote loose objects world-readable. Because a non-Git workspace usually has no `.gitignore`, those snapshots contain everything outside the built-in ignore list — `.env`, private keys, credential files — so on a shared POSIX host any local user could read the whole workspace out of `<storeRoot>/repos/<sha256>.git/objects/`. Both directories are now created with mode `0700` (plus an explicit `chmod` for a store root created earlier), and fresh private repositories set `core.sharedRepository=0600`. README and SECURITY.md now document what these snapshots contain; a store created by an earlier version keeps its original object modes, so remove `<storeRoot>/repos` once on a shared host.

## [1.6.1] - 2026-09-07

### Fixed

- **Repository resolution from a subdirectory.** `git rev-parse --git-dir`/`--git-common-dir` print paths relative to the process working directory, but both were resolved against the worktree root. Starting the agent in a subdirectory of a Git repository therefore produced a `commonDir` outside the repository, sending `GIT_DIR`, session history (`<commonDir>/omp-undo-redo/history`), and checkpoint ownership records to a path that does not exist. Now resolved against the working directory, so all cwd positions agree.
- **History checkpoint validation accepted prototype keys.** `isSessionCheckpoint` tested the reason with `in` against an object map, so a persisted checkpoint carrying `reason: "toString"` (or `constructor`, `__proto__`, `hasOwnProperty`) passed validation and reached the UI as a generic fallback message. The reason set is now a single `as const` array checked with `includes`, and the `FileCheckpointUnavailableReason` union is derived from it.

### Changed

- Repository resolution issues one `git rev-parse` instead of three, removing two process spawns per turn.
- **Breaking: requires Node.js >= 22** (`package.json` `engines`, CI). Node 20 reached end of life in April 2026; the extension now uses the built-in `Promise.withResolvers()` instead of a hand-rolled equivalent. Reverted in 1.6.2, which should be used instead; this should not have shipped in a patch.
- Internal cleanup with no behavior change: `/undo` and `/redo` share one `runNavigation`/`makeHandler` path (`src/commands/navigate.ts`), repeated atomic JSON writes and ref helpers moved into `src/core/atomic-write.ts` and `src/core/git-refs.ts`, test scaffolding shared through `test/helpers.ts`, and dead exports, unreachable branches, `.npmignore`, and `scripts/check-dist.mjs` removed (~1,200 net lines deleted).

## [1.6.0] - 2026-09-05

### Changed

- **Breaking: Consolidated to Git-only snapshot engine.** The custom JavaScript BlobStore and all associated code have been retired. All workspaces now run on native Git snapshotting:
  - Git workspaces snapshot into custom refs (`refs/omp-undo-redo/history/`) inside the existing repository without touching `HEAD` or index.
  - Non-Git workspaces unconditionally use Private-Git under `<storeRoot>/repos/<sha256(cwd)>.git` with the workspace as worktree and built-in ignore seeding.
- **Breaking: Removed `OMP_UNDO_REDO_PRIVATE_GIT`.** Non-Git workspaces always use Private-Git. Setting `OMP_UNDO_REDO_PRIVATE_GIT=0` no longer activates a fallback blob store.
- **Breaking: Removed `OMP_UNDO_REDO_MAX_STORE_MB`.** Retention-by-age (`OMP_UNDO_REDO_RETENTION_DAYS`, default 2 days) is now the sole storage limit; there is no byte cap.
- **Breaking: Missing Git binary degrades to session-only navigation.** Environments without a `git` executable no longer restore files; `/undo` and `/redo` navigate the agent session context only, with one clear warning notification per session.
- **Breaking: Removed 16 MiB per-file capture limit.** Git captures all non-ignored files without a size cap.
- **Renamed `OMP_UNDO_REDO_BLOB_DIR` to `OMP_UNDO_REDO_STORE_DIR`.** The old environment variable name remains supported indefinitely as a fallback alias.
- **Downgrade-safe:** History files written by 1.6.0 use the unchanged v2 schema and reason set; rolling back to 1.5.x reads them normally.
- **Legacy disk storage auto-reclaimed:** Existing `<storeRoot>/blobs`, `trees`, `refs`, `locks`, `leases`, `journals`, and `history` directories from pre-1.6 blob-mode sessions are automatically removed once the store has been untouched for 7 days, reclaiming up to ~1 GiB of legacy disk space with no manual action required.

### Removed

- Deleted custom JavaScript BlobStore implementation (`src/core/blob-store/`, `src/core/blob-checkpoints.ts`, `src/core/blob-history-store.ts`, benchmark scripts, and associated tests — ~5,270 LOC removed).

## [1.5.6] - 2026-08-27

### Fixed

- **Blob-store lock & lease protocol hardening (scope canonicalization & liveness heartbeats):**
  - **Textual path aliasing / split-brain prevention:** `BlobStore`, `StoreLocks`, `StoreLiveness`, `captureSnapshot`, `applySnapshot`, and `invalidateCache` now canonicalize store and workspace roots via native `realpath` (`canonicalPath`/`canonicalPathSync` in `src/core/blob-store/fs.ts`), ensuring symlinks, Windows 8.3 short paths, casing differences, and relative path spellings hash to identical lock keys (`src/core/blob-store/locks.ts`, `src/core/blob-store/index.ts`, `src/core/blob-store/liveness.ts`).
  - **Lock heartbeats & PID recycling protection:** lock holders write `{ pid, hostname, ownerId, startedAt }` atomically via temp file and maintain a 5s heartbeat (`utimes`). Same-host contenders reap dead processes instantly on `ESRCH` and reclaim hung/recycled PIDs when heartbeat is stale (>30s) (`src/core/blob-store/locks.ts`).
  - **Cross-host split-brain protection:** foreign-host locks are never reaped on short heartbeats, preventing clock-skew lock theft on shared network mounts (NFS/SMB); an abandoned foreign lock is reclaimed only after a conservative 24h fallback window (`src/core/blob-store/locks.ts`).
  - **Release-after-reap fencing:** lock release closure verifies `owner.json` still matches `ownerId` before deleting, ensuring a stalled holder that wakes up after being reaped never deletes a new holder's active lock (`src/core/blob-store/locks.ts`).
  - **Lease liveness refresh:** repeat `publishLease()` calls refresh lease `mtime` via `utimes`, keeping long-running active sessions fresh (`src/core/blob-store/liveness.ts`).

## [1.5.5] - 2026-08-26

### Changed

- **Private-repo eviction is now multi-gated and recoverable.** A vanished workspace alone no longer destroys a snapshot repository at the next sweep: eviction requires the workspace `stat` to fail with ENOENT/ENOTDIR twice (200ms apart, so a single mount/AV/lock hiccup cannot trigger it), the repo to be idle ≥24h, no captures/finalizations/operations in flight, and no live `git gc` (`gc.pid`). Qualifying repos are renamed to `<hash>.git.evicted-<ts>` and their bytes removed only after 7 days, so a false positive stays recoverable — previously a single failed `stat` of any error kind irreversibly `rm -rf`'d the repo and every snapshot in it.
- Shutdown private-GCs now sequence strictly after the eviction sweep finishes instead of racing it (a concurrent `gc --prune=now` both held handles through the rename and bumped mtimes past the idle gate); they skip repos eviction renamed away. Housekeeping remains off the shutdown latency path.

## [1.5.4] - 2026-08-25

### Fixed

- **Cross-process expiration no longer destroys live session history (per-process active-set blindness):** retention sweeps filtered candidates only against the local process's in-memory active set, so a sweeper in one process could delete git refs / blob refs and tombstone a session that another process (same repo `commonDir` or shared blob store) was actively resuming. A resume racing the ref deletion then re-persisted the degraded state, durably converting file-restorable checkpoints into navigation-only rows. Fixes: history stores never persist runtime-downgraded checkpoints — `load()` rewrites the stored document with the original coordinates and a fresh timestamp only (`src/core/history-store.ts`, `src/core/blob-history-store.ts`); every load/save touches a cross-process heartbeat marker (`<historyDir>/.active.<sessionHash>`, TTL 24h) that both sweepers honor alongside the local active set, with a pre-deletion re-check (`src/core/history-liveness.ts`, `src/core/history-store.ts`, `src/core/blob-store/gc.ts`, `src/core/prune-tombstones.ts`); a 10-minute unref'd interval re-asserts liveness for all locally tracked sessions so idle-but-open sessions stay protected (`src/index.ts`).
- Tombstones are now authoritative until superseded: a live owner's `save()` clears its own expiration marker so post-expiry sessions recover undo capability on their next turn instead of reporting "expired" until tombstone pruning; sweeps remove any history JSON that coexists with a standing tombstone (residue from a concurrent load rewriting the file mid-sweep), keeping the marker authoritative without resurrecting data.
- Storage-cap eviction keeps its hard oldest-first guarantee: liveness is enforced purely by heartbeat markers (a live session in any process is never evicted), while unprotected stale sessions remain ordinary candidates — the cap is met as before instead of being soft-floored.

## [1.5.3] - 2026-08-25

### Fixed

- Serialize turn finalization against undo/redo: `recordTurnEnd` and redo invalidation now run through the same navigation chain as `undo()`/`redo()` (`src/core/session-navigation.ts`), so a turn recorded while an undo was still applying its patch can no longer leave a persisted cursor claiming the wrong checkpoint state — previously the durable history survived with a cursor that pointed past the actual worktree position, and the next redo applied the wrong delta.
- `/undo` and `/redo` now bounded-wait (same `captureDeadlineMs` budget as the capture guard) for an in-flight turn finalization before navigating (`src/index.ts`), including the deferred finalize of an overrunning capture; previously a fast command could run against an empty or stale history while the last turn's checkpoint was still being written, reporting "Nothing to undo" for the turn the user meant to revert.
- Recognize undo/redo's own session-tree navigation synchronously before queuing invalidation (`src/core/session-navigation.ts`), so the host's awaited `session_tree` dispatch cannot queue an invalidation behind the very navigation that triggered it.

### Changed

- History stores now distinguish a never-recorded session (`missing`) from existing-but-unloadable metadata (`unusable`) in `HistoryLoadResult` (`src/core/types.ts`, `src/core/history-store.ts`, `src/core/blob-history-store.ts`). Resuming over corrupt durable history warns once and continues session-only; fresh sessions stay silent.
- Diagnostics: a failed turn finalization is logged to stderr instead of vanishing silently.

### Documentation

- README/SECURITY accuracy pass: rollback scope limited to workspace files (not shell/network/editor effects), per-mode symlink behavior (blob-store fallback skips them, Private-Git restores them), blob-mode walker does not parse workspace `.gitignore`, plaintext retention of sensitive files and the 4 MiB per-path ceiling, journal-quarantine semantics (`journals/failed/`, partial restore possible, mutation refused), host-ID sharing consequence for live remote sessions, 64 KiB runtime state-write cap, concurrency claims scoped to a single agent process. `SECURITY.md` added to the published tarball (`package.json`).

## [1.5.2] - 2026-08-21

### Fixed

- **Store leak remediation (6 channels):** background `reapStaleRuntimes` for `~/.omp/omp-undo-redo/runtime/<pid>/` with `hostname` guard + `kill(pid,0)` + 24h `mtime` fallback against PID recycling (`src/core/runtime-action-state-store.ts:14,122,139-235`), `reapStaleLeases` for `~/.omp/omp-undo-redo/leases/*.json` after active-ref sweep (`src/core/blob-store/liveness.ts:118-183`, `src/core/blob-store/gc.ts:43-49`, `src/core/blob-store/index.ts:118`), `*.expired.json` tombstone pruning at `retentionDays*2` (shared `src/core/prune-tombstones.ts:6`, `src/core/history-store.ts:4,318`, `src/core/blob-store/gc.ts:164`), `host-id.*.tmp` cleanup on `resolvePersistentHostId` (`src/core/checkpoint-owners.ts:183`), one-time `~/.omp/omp-undo-redo/git-indexes/` removal and `%TEMP%/omp-undo-redo-index|patch-*` orphan sweep >24h preserving warm `SnapshotIndexLease` (`src/index.ts:373-397`). All sweeps deferred `setTimeout(2000).unref()` — zero handler latency.
- **Short-form (8.3) path canonicalization:** `canonicalCwdSync`/`canonicalCwd` now walk to nearest existing ancestor when `realpath` fails (`src/core/private-repo.ts:34-74`), and `ensureExclude` canonicalizes both `storeRoot` and `worktree` before `relative()` (`src/core/private-repo.ts:117-120`) — fixes mismatched `privateRepositoryPath` and `isPrivateRepository` string compares on Windows 8.3 store roots.
- **Flaky-test hardening:** `bounded-capture` now waits for `write-tree`/`commit-tree` chain and retries `undo` on `still being captured` (`test/bounded-capture.test.ts:360`), `private-gc` window 50→80 polls + 60s timeout (`test/private-gc.test.ts:149`), `private-repo` asserts against canonical store root (`test/private-repo.test.ts:99`), `runtime-action-state-store` expects `hostname` in `RuntimeMarker` (`test/runtime-action-state-store.test.ts:76`), and `blob-store` stale-ref test preserves lease-file lifetime ordering.

### Changed

- `RuntimeMarker` now includes `hostname` (`src/core/runtime-action-state-store.ts:14-21`) — cross-host `/runtime` shares no longer risk remote PID reaping.
- Deduplicate `*.expired.json` pruning into `src/core/prune-tombstones.ts` and single-parse lease JSON in `reapStaleLeases` (`src/core/blob-store/liveness.ts:143-166`).

## [1.5.1] - 2026-08-21

### Performance

- Persist the Git alternate index across turns instead of deleting it after each `after` snapshot (`src/core/checkpoints.ts:21-37,172-183,448-540`, `src/index.ts:34,1007`). The first turn seeds the index with a full `git add -A` to populate the stat cache; all later `before`/`after` snapshots reuse the warm index and skip re-hashing unchanged tracked and previously-added untracked files via git's stat-dance. `HEAD^{tree}` changes, `.gitignore` updates (normalization via `diff-index --diff-filter=ADT` + `reset`), and aborted-turn cleanup correctly invalidate the cached index and fall back to a fresh seed.

### Fixed

- Avoid a full cold re-hash on every `before` turn for Git workspaces with large untracked trees: cross-turn persistence eliminates the per-turn `read-tree HEAD^{tree}` + cold `add -A` that previously made each turn pay full-index cost twice.

## [1.5.0] - 2026-08-19

### Added

- Snapshot non-Git workspaces through a private per-workspace Git repository (opencode parity): the repository lives under the store root, snapshots use the same alternate-index machinery as regular Git mode, and the private repo is excluded from its own snapshots. Set `OMP_UNDO_REDO_PRIVATE_GIT=0` to force the previous blob-store behavior for non-Git workspaces.
- Private-Git repositories seed the blob store's built-in ignore list (`node_modules`, `dist`, `.omp`, and similar) into `info/exclude`, so dependency/build/state directories are skipped on non-Git workspaces just like they are in blob mode.
- Private-repo housekeeping: a background `git gc --prune=now` runs after every 20 captured snapshots per private repo (and at shutdown, when a gc is due), so unreferenced snapshot objects are reclaimed promptly; stale private repositories are evicted when their workspace disappears.

### Fixed

- **`info/exclude` growth:** `ensureExclude` (`src/core/private-repo.ts`) re-appended the full entry set on every launch (12 defaults × N launches). It now appends only missing entries, skips the write when nothing changed, dedupes existing bloated files (unless they contain `!` negations), and writes via temp file + rename.

- Bound checkpoint capture: `before_agent_start`, `agent_end`, and the undo/redo commands now wait at most ~3 s for an in-flight capture and finalize an overrunning capture in the background, so extension handlers can never hit the host's 30 s handler timeout on huge non-Git workspaces (previously the whole workspace walk ran inside the handler).
- Keep a deferred (overrunning) capture's finalize bound to its own turn: it records the checkpoint captured at that turn's start with the leaf captured at that turn's end, and a later turn that starts while the capture is still settling gets no new capture instead of stacking overlapping `git add` runs — so a slow capture can never be recorded against the wrong turn's leaf or pre-turn state.

### Changed

- Non-Git workspaces silently switch from the blob store to the private per-workspace Git repository on upgrade. Existing blob-mode session history (and blob-mode checkpoints held by the 2-day retention) is not visible through the new backend; the blob store fallback remains available via `OMP_UNDO_REDO_PRIVATE_GIT=0`.

## [1.4.1] - 2026-08-18

### Fixed

- Restore the undo/redo cursor on resume when the session was left at an undone turn or at a tree position browsed away from the cursor. Previously, resuming such a session silently discarded the whole durable file history and fell back to conversation-only undo. Completed Git and non-Git checkpoints plus the undo/redo cursor now survive a normal terminal restart in every multi-turn case, matching the README guarantee.
- Treat the persisted history state as authoritative when all of its checkpoints still exist in the session tree, instead of re-deriving the cursor from the current tree leaf. Browsing the tree does not move the undo/redo cursor or the file state, so a leaf-based cursor guess conflicted with the workspace snapshot state.

### Changed

- Remove the now-unused leaf-matching load scan and the dead `expectedLeaf`/`matchesEffectiveLeaf` helpers from the history stores.

## [1.4.0] - 2026-08-17

### Changed

- Internal refactor: split the 1756-line `BlobStore` class into a facade plus single-concern modules under `src/core/blob-store/` (locking, liveness/leases, workspace walking, apply/rollback, refs, manifest codec, size accounting, garbage collection). No behavior change; the public API surface is unchanged.
- Note for deep importers: the module previously at `src/core/blob-store.ts` (built to `dist/core/blob-store.js`) now lives at `src/core/blob-store/index.ts` (built to `dist/core/blob-store/index.js`). Imports from the package root are unaffected.
- Declare the public entry points explicitly with a `package.json` `exports` map (the package root and `./package.json`). Deep imports into `dist/` were never documented; they now fail with Node's standard `ERR_PACKAGE_PATH_NOT_EXPORTED` instead of silently depending on internal file layout.

## [1.3.3] - 2026-08-14

### Performance

- Scope non-Git snapshot captures and applies to a per-workspace filesystem lock instead of the single global store lock, so a slow capture in one workspace, session, or process no longer blocks snapshots, applies, or garbage collection in another.
- Hold the store lock only around tree-manifest and ref publication; workspace walks (reads, content-addressed blob writes, and journal recovery) run outside it. GC defers its sweep while any capture is in flight — tracked by heartbeat markers in the shared store — so blobs a walk just wrote are never collected before the ref that references them is published, and captures still reclaim unreferenced data immediately when no capture is running.

## [1.3.2] - 2026-08-13

### Performance

- Defer the store-wide expiration and garbage-collection sweep to a background run shortly after extension startup so session initialization and the first undo/redo no longer block on a scan of the entire shared store.
- Skip the O(store) tree-manifest and blob sweep when nothing was actually expired or evicted; stale active-ref cleanup for crashed owners still runs on every pass.
- Track blob store size incrementally (exact bytes for writes, deletion-adjusted after GC) so storage-cap eviction checks are O(1) instead of re-walking every blob and tree file per evicted session.

## [1.3.1] - 2026-08-13

### Performance

- Drop the per-entry `realpath` from non-Git workspace walks; storage-root containment is now a normalized string-prefix comparison against canonical roots, with `realpath` retained only for the rare symbolic-link entries whose true target can diverge from their name path.
- Replace per-directory stat batches with a single global concurrency limit (`walkConcurrency` option on `BlobStore`, default `16`, capped at `64`), overlapping directory reads and per-file metadata stats across the whole tree without multiplying through depth.
- Skip the tree-manifest rewrite and its `exists` probe when the captured tree ID matches the validated workspace cache, and write the on-disk manifest from the already-hashed canonical string instead of serializing the entries a second time.
- Add `npm run bench:walk` (`scripts/bench-walk.mjs`) to measure cold, warm, and incremental non-Git captures on a synthetic workspace.

## [1.3.0] - 2026-08-12

### Added

- Add snapshot history retention: dormant session histories untouched for longer than `OMP_UNDO_REDO_RETENTION_DAYS` (default `2`) are expired automatically at startup, so Git refs, blob objects, and history files no longer grow without bound. Expired sessions resume with a warning and session-only undo/redo.
- Add a storage cap for the non-Git blob store via `OMP_UNDO_REDO_MAX_STORE_MB` (default `1024`, i.e., 1 GiB): when the store exceeds the cap, the oldest inactive session histories are evicted iteratively until it drops back below.
- Track history access with `lastAccessedAt` (history schema v2, backward compatible with v1) and write expiration tombstones so expired history is reported distinctly from missing or corrupt history.
- Verify candidate sessions against a live active-session set during expiration so sessions that start concurrently within the same agent process are never expired by their own startup.

### Changed

- Bump history store schema to v2; readers accept v1 and v2, and re-saving writes v2 with a refreshed `lastAccessedAt`.
- Delete both resumable and stale active refs during expiration and always run garbage collection after cleanup, keeping the blob store consistent.
- Default retention and storage cap are each `0`-disablable; setting both to `0` disables automatic cleanup entirely (indefinite retention).

### Documentation

- Document retention and storage-cap configuration, the interaction rules between the two variables, how to set them per platform, and the expiration behavior and user-visible messages.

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
- Add conservative owner-scoped v2 checkpoint refs with repository-local leases and asynchronous cleanup for only provably stale same-host owners. Linux cleanup is additionally bound to kernel boot and PID namespace identity; unresolved runtime scope, existing ownerless refs, and uncertain ownership cases remain manual-cleanup paths.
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
