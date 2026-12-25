# OMP Undo/Redo

[![npm version](https://img.shields.io/npm/v/%40baylarsadigov%2Fomp-undo-redo)](https://www.npmjs.com/package/@baylarsadigov/omp-undo-redo)
[![npm downloads](https://img.shields.io/npm/dm/%40baylarsadigov%2Fomp-undo-redo)](https://www.npmjs.com/package/@baylarsadigov/omp-undo-redo)
[![CI](https://github.com/Baylar55/omp-undo-redo/actions/workflows/ci.yml/badge.svg)](https://github.com/Baylar55/omp-undo-redo/actions/workflows/ci.yml)

`/undo` and `/redo` for [Oh My Pi (OMP)](https://omp.sh) and [Pi](https://pi.dev). `/undo` takes the conversation back to your last prompt and puts your files back as they were before that turn; `/redo` goes forward again. No changes to the agent's source or session format.

Used by [harness-remote](https://github.com/giuliastro/harness-remote), whose remote clients offer Undo and Redo for OMP sessions through this extension.

Know this before relying on it:

- **Snapshots are plaintext copies of your worktree**, kept outside the repository: in Git projects, unignored files such as `.env.local`; in non-Git folders, `.env` and private keys too. They are deleted 2 days (configurable) after the session's last use, not securely erased. Git LFS file content is kept longer; see [SECURITY.md](./SECURITY.md#snapshot-storage).
- **`/undo` reverts every file changed during the turn**, including edits from your editor or a build watcher, and lists what it restored. A turn [can outlast the agent's reply](#usage).
- **Not restored:** ignored files, nested Git repositories, files locked by another program, Git LFS content removed by `git lfs prune`. A file a turn moved out of a nested repository stays where the turn put it, and the result names it. If it was copied and then deleted instead, moved over an existing file, or rewritten after the move, `/undo` can lose it; `/redo` returns it until your next prompt. A turn that touched files under a symlink or Windows junction cannot be undone or redone until the link is replaced.
- **No file snapshots** in a non-Git home directory, drive root or temp directory: only the conversation moves back.

Details: [What gets stored and what isn't restored](#what-gets-stored-and-what-isnt-restored). Problems: [Troubleshooting](./docs/troubleshooting.md).

## Installation

Requires OMP 18.3.2+ (extensions run under Bun) or Pi with Node.js 22+, and Git 2.25+. Without Git, or if the snapshot store cannot be set up, undo/redo moves only the conversation and you are told once per session. Store setup is retried every turn; a missing Git is not.

Install through the agent; a plain `npm install` does not register the extension.

```sh
# OMP
omp plugin install @baylarsadigov/omp-undo-redo
omp plugin install @baylarsadigov/omp-undo-redo@1.8.1   # pin a release

# Pi
pi install npm:@baylarsadigov/omp-undo-redo
pi install npm:@baylarsadigov/omp-undo-redo@1.8.1       # pin a release
pi update --extensions                                  # update
```

In Pi, confirm with `pi list` and restart the TUI; `/undo` and `/redo` then appear in slash-command completion.

## Usage

- `/undo` goes back to the latest prompt, dropping the assistant's reply and tool activity and restoring the files changed in that turn. The prompt itself stays in the session tree.
- After OMP's `/retry`, the retry is a turn of its own: the first `/undo` goes back to where the retry started (the failed reply, or the tool calls it ran again), the next one to the prompt.
- `/redo` reapplies the last undo. A new prompt or any other successful tree or session navigation clears redo history; `/undo`, `/redo`, and cancelled or no-op navigation keep it.

Neither command takes arguments or starts a model turn. Both wait for the agent to become idle (no time limit), then up to 3 s each for an in-flight snapshot and for the last turn's finalize; if either is still running, nothing changes and you get a warning.

Snapshots are taken when a turn starts and when it ends, so anything that changes a file mid-turn (a formatter on save, another OMP process in the same repository) is reverted with the agent's edits. Check the restored-file list ("Restored files: notes.md, src/app.ts.") for files the agent did not touch. Edits made after the turn are safe: if they overlap the turn's changes, `/undo` refuses and names the conflicting files (an edit anywhere in a file the turn renamed counts, since the rename changes the whole file); otherwise they stay in place.

A turn can outlast the agent's reply. Unless you interrupted the reply, OMP keeps the turn open while background jobs or subagents run, until the agent has handled their results, so that `/undo` covers their edits too; Pi before 0.80.4 always keeps it open. Your next prompt, `/undo`, `/redo`, session navigation or quitting ends a turn still open. Files you edit before it ends count as changed during the turn: `/undo` reverts them too, without a conflict warning, and `/redo` brings them back. Files a job changes after the turn ended are not part of it.

- **Restarts:** history survives resuming the session in the same worktree until retention expires, even if it was used in another linked worktree meanwhile. If file history is missing, undo moves only the conversation, with a warning.
- **Moving the session** (`/move`, `/wt`, `!cd`) to another worktree or non-Git folder clears redo, and undo never touches the folder you left: turns made there move only the conversation. Move back and their files can be undone again.
- **Subagents** (`task`, eval `agent()`, `/tan`) have no undo of their own; their edits belong to the parent turn while it is open.
- **Staged changes stay staged:** the Git index is never touched, so `git status` may show `MM`. See [Staged changes after undo or redo](./docs/troubleshooting.md#staged-changes-after-undo-or-redo-mm-in-git-status).
- **Interrupted undo/redo** is settled on the next session load. If files were left partly restored, follow [Restoring files after an interrupted undo or redo](./docs/troubleshooting.md#restoring-files-after-an-interrupted-undo-or-redo).
- **Limits:** about 9,000 turns of history survive a resume. A turn whose first snapshot is not ready within 25 s of a tool call is recorded conversation-only.

Internals: [docs/architecture.md](./docs/architecture.md).

## What gets stored and what isn't restored

Snapshots are plaintext Git objects in the store (`~/.omp/omp-undo-redo/repos/` by default), kept for the [retention period](#configuration):

- **Git projects:** tracked files plus untracked files `.gitignore` does not exclude. Your `HEAD`, branches and index are never touched, and mirror push/clone, `git bundle create --all` and `git log --all` never see the snapshots.
- **Non-Git folders:** everything except the built-in ignore list (`.git`, `.hg`, `.svn`, `node_modules`, `.history`, `dist`, `coverage`, `.omp`, `.next`, `build`, `out`, `target`, `.vs`, `.idea`, `__pycache__`, `.venv`, `.gradle`), matched as folders at any depth: a file with one of these names, such as a `build` script, is included. So `.env`, `id_rsa`, `*.pem` are included, and a hand-written `docs/build/` is not.
- **Through a Windows junction** (`mklink /J`): Git reads it as a plain folder, so snapshots also copy the files it points at, even outside the workspace. Directory symlinks are stored as links and never followed.
- **Skipped entirely:** your own home directory without Git (and folders above it such as `C:\Users` or `/home`), drive roots, your OS temp directory and the shared temp directories (`/tmp`, `/var/tmp`, `C:\Windows\Temp`), since snapshotting would copy `.ssh`, `AppData`, browser profiles or other users' temp files. Their subfolders are normal workspaces. Running `git init` there does not make it safe: Git mode then snapshots everything not gitignored.

Left as they are by `/undo` and `/redo`:

- **Ignored files:** matched by `.gitignore` or the built-in list.
- **Nested Git repositories and submodules:** contents and `HEAD` untouched; the result names them.
- **Files and folders Git could not read** at snapshot time (locked, e.g. Visual Studio's `.vs` databases, no read permission, or a folder path past 260 characters with `core.longpaths` off); the result names them. For long paths, `git config core.longpaths true` in the repository lets later snapshots capture and restore them.
- **File permissions:** Git records only the executable bit. A file that is rewritten keeps its permissions, but one the turn deleted, or that `/redo` creates again, comes back with the default ones: on Linux and macOS, run `chmod 600` on a private key restored that way.
- **Pruned Git LFS files:** snapshotting runs clean filters like `git add`, writing LFS objects to `.git/lfs/objects` (or the store's `lfs/` for non-Git folders). If `git lfs prune` removed one and LFS cannot download it again, the restore is rolled back; if the file's current version was pruned too, it is left empty.
- **Rewritten history:** in Git mode, content reachable from `HEAD` is shared with your repository until the next store gc. Rewriting and pruning it before then (`git filter-repo`, BFG) makes those checkpoints unrestorable; undo/redo reports the failure rather than restoring part of them. Normal `git gc --prune=now` is safe.

Refused whole: an undo or redo that would write, create or delete a file under a symlink or junction in the workspace writes nothing and names those files. See [Undo or redo refused: files under a symlink or junction](./docs/troubleshooting.md#undo-or-redo-refused-files-under-a-symlink-or-junction).

## Configuration

Optional environment variables applied process-wide (e.g. `export OMP_UNDO_REDO_RETENTION_DAYS=7`, or `setx OMP_UNDO_REDO_RETENTION_DAYS 7` on Windows, then open a new terminal). `OMP_UNDO_REDO_RETENTION_DAYS` is read once at startup; paths and debug logging are read on use.

| Variable                       | Default                        | Meaning                                                                                                                                                                                    |
| ------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OMP_UNDO_REDO_RETENTION_DAYS` | `2`                            | Days file history is kept after a session's last use. Fractions allowed, down to about 30 minutes; `0` keeps it forever; invalid values are ignored.                                       |
| `OMP_UNDO_REDO_STORE_DIR`      | `~/.omp/omp-undo-redo`         | Store and history root (legacy alias `OMP_UNDO_REDO_BLOB_DIR`). Changing it starts an empty store: older turns can no longer restore files, and the old directory is not moved or deleted. |
| `OMP_UNDO_REDO_RUNTIME_DIR`    | `~/.omp/omp-undo-redo/runtime` | Action state for external clients. Without a store variable, the store follows it: to its parent if the directory is named `runtime`, otherwise to itself.                                 |
| `OMP_UNDO_REDO_DEBUG`          | unset                          | `1` logs every git command, including your paths, to `<storeRoot>/debug.log`. See [Collecting a debug trace](./docs/troubleshooting.md#collecting-a-debug-trace).                          |

Store directories are created owner-only (`0700` on Linux/macOS; on Windows they inherit the parent's ACL); a root you set yourself keeps its permissions.

**Expiry** runs in the background shortly after startup, covers every store, and never touches a session in use. Expired turns resume conversation-only, with a warning. Stores of deleted workspaces are set aside after 24 idle hours and removed 7 days later. Details: [Storage maintenance](./docs/architecture.md#storage-maintenance).

## Contributing

`npm run verify` runs format, lint, typecheck, tests, build and package checks. Use only public OMP extension APIs and do not commit `dist/`. See [CONTRIBUTING.md](./CONTRIBUTING.md); releases follow [RELEASE.md](./RELEASE.md) (never commit npm tokens or secrets). Report vulnerabilities per [SECURITY.md](./SECURITY.md), not in public issues; bugs and feature requests go to the [issue tracker](https://github.com/Baylar55/omp-undo-redo/issues).

## License

[MIT](./LICENSE). Copyright © 2026 Baylar Sadigov.
