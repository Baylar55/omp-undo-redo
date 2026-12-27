# Architecture

The source is split into layers. A file imports only from its own folder and from the layers
below it; `npm run lint` enforces this (`eslint.config.mjs`: the `layer(...)` entries, plus the
type-only rule for `host/`).

## Layers

```
            src/index.ts  (package entry: re-exports only)
                  │
            src/extension.ts  (wires everything together)
                  │
   L5  host/      (OMP/Pi event + command adapters, command texts)
                  │
   L4  session/   (per-session turn state machine, undo/redo cursor, housekeeping orchestration)
                  │
        ┌─────────┼──────────┐
   L3  snapshot/  history/   runtime/      (siblings: they never import each other)
        └─────────┼──────────┘
                  │
   L2  store/     (snapshot stores, refs, owners, maintenance)
                  │
   L1  infra/     (git process, paths, fs, async, logging, parsers)

   L0  src/types.ts, src/shared-texts.ts, src/host-contract.ts
       (types, constants and texts only; importable by every layer)
```

## Allowed imports

A file may import only from its own folder, from the folders listed for it, and from Node / the
host package types.

| Importing folder / file                | May import from                                                            |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `src/types.ts`, `src/host-contract.ts` | `@oh-my-pi/pi-coding-agent` (type-only), each other                        |
| `src/shared-texts.ts`                  | `src/types.ts`                                                             |
| `src/infra/`                           | L0                                                                         |
| `src/store/` (incl. `maintenance/`)    | `infra/`, L0                                                               |
| `src/snapshot/`                        | `store/`, `infra/`, L0                                                     |
| `src/history/`                         | `store/`, `infra/`, L0                                                     |
| `src/runtime/`                         | `infra/`, L0                                                               |
| `src/session/`                         | `snapshot/`, `history/`, `runtime/`, `store/`, `infra/`, L0                |
| `src/host/`                            | `session/registry.ts` (+ `services`, `navigation` types), below `session/` |
| `src/extension.ts`                     | everything except `src/index.ts`                                           |
| `src/index.ts`                         | everything                                                                 |

## Files

```
src/
├── index.ts                     package entry: default + type
├── extension.ts                 ompUndoRedo(): builds services, registry, registers events/commands
├── types.ts                     shared domain types
├── shared-texts.ts              texts host/ and session/ share: UNAVAILABLE_TEXTS, manualRestoreMessage, TROUBLESHOOTING_URL
├── host-contract.ts             host assumptions: deadlines, AnyContext, landing rule, session_exit
│
├── infra/
│   ├── async.ts                 withRetry, timedOutAfter, track
│   ├── fs.ts                    pathExists, writeFileAtomic, writeJsonAtomic, writeExclusive, removeDirWithRetry
│   ├── paths.ts                 canonicalCwd, store/runtime root resolution, checkpointNamespace
│   ├── debug-log.ts             debugLog (OMP_UNDO_REDO_DEBUG), logFailure, reportFailure
│   ├── git-parse.ts             parseRefLines, parseTreeChanges
│   └── git-runner.ts            createGitRunner (spawn, timeouts, env sanitizing, Windows), invoke, invokeRecords, run
│
├── store/
│   ├── refs.ts                  ref namespace and listing, gc-pending mark, batched/loose ref deletion
│   ├── discovery.ts             resolveRepository (rev-parse → DiscoveredRepository)
│   ├── setup.ts                 store creation shared by both kinds (concurrent setup, retries)
│   ├── git-store.ts             Git-mode store: ensureGitSnapshotStore, runner env (alternates)
│   ├── private-store.ts         Private-Git store: config, excludes, refused workspaces
│   ├── pinning.ts               copy/keep borrowed objects safe from gc
│   ├── host-identity.ts         persistent host id, runtime scope (boot + Linux PID namespace)
│   ├── owners.ts                CheckpointOwnerRegistry: leases, liveness, stale-owner cleanup
│   ├── backend.ts               resolveBackend: git / private / session-only
│   └── maintenance/
│       ├── lock.ts              withStoreLock: one maintenance job per store across processes
│       ├── gc.ts                runPrivateGc, runCaptureGc, storeNeedsGc, GcQueue
│       ├── eviction.ts          evictStalePrivateRepos, storeSource
│       └── temp-sweep.ts        sweepOrphanTempIndexes
│
├── snapshot/
│   ├── markers.ts               commit-message markers, autocrlf helpers, OutsideSnapshot
│   ├── index-leases.ts          alternate-index lease pool (IndexLeasePool, one per extension copy)
│   ├── tree.ts                  build one snapshot commit (fresh or from a lease)
│   ├── nested-files.ts          files a turn moved out of a nested repository
│   ├── checkpoint-refs.ts       checkpoint ref names, promotion, release
│   ├── capture.ts               prepareBeforeTurn, finishAfterTurn
│   ├── restore-scope.ts         which paths a restore may touch
│   └── restore.ts               applyCheckpoint (patch, check, apply, rollback)
│
├── history/
│   ├── layout.ts                history dir / file / intent / tombstone paths
│   ├── codec.ts                 history JSON schema: parse, validate, bound
│   ├── reconstruct.ts           rebuild session-only history from the session branch
│   ├── tombstones.ts            read + prune *.expired.json
│   ├── liveness.ts              .active.<hash> heartbeats
│   ├── retention.ts             expire dormant sessions, readRetentionDays
│   └── store.ts                 SessionHistoryStore (load/save/intents)
│
├── runtime/
│   ├── reaper.ts                runtime marker type + stale runtime directory sweep
│   └── action-state.ts          RuntimeActionStateStore
│
├── session/
│   ├── notices.ts               session-level notice texts
│   ├── navigation.ts            SessionNavigation (cursor, undo/redo, intents)
│   ├── recovery.ts              settle an undo/redo cut short by a crash
│   ├── services.ts              ExtensionServices: deps, sets and flags of one extension copy; SessionState type
│   ├── controller.ts            session record lookup and re-keying, navigation initialization
│   ├── turn.ts                  Turn: one turn's phase and checkpoint, every phase change
│   ├── turn-start.ts            before_agent_start + tool_call logic, capture tracking
│   ├── turn-end.ts              agent_end logic, deferred finalize
│   ├── housekeeping.ts          boot/shutdown housekeeping, retention sweep orchestration
│   └── registry.ts              SessionRegistry: session and turn events, /undo and /redo guards, switch/release, heartbeat, shutdown
│
└── host/
    ├── messages.ts              command result texts
    ├── commands.ts              /undo and /redo handlers
    └── events.ts                pi.on(...) registrations
```

## Responsibilities

- **`host-contract.ts`**: every assumption about the OMP/Pi host that lower layers rely on. When a
  host release changes behavior, read this file first.
- **`store/`**: a snapshot store is the extension's own repository (Git mode: a bare one that borrows
  the user's objects through alternates; Private-Git: one per workspace, with the workspace as its
  worktree). `maintenance/` keeps stores bounded: gc, eviction of stores whose workspace vanished,
  and orphaned temp directories.
- **`snapshot/`**: the two snapshots of a turn and restoring one over the worktree. Commit-message
  markers are the single source of what a snapshot left out.
- **`history/`**: the per-session history file in a store, its schema, expiry and liveness.
- **`runtime/`**: the observational `runtime/<pid>/` state for external clients.
- **`session/`**: one `SessionState` record per session in `ExtensionServices.sessions`. A session
  left by `/new`, `/resume`, fork or handoff has its record deleted once its in-flight work settles
  (`releaseLeftSession`); a later resume rebuilds it. `services.ts` holds data only; logic lives in
  the other session modules, which take `services` as their first parameter. See
  [Turn phases](#turn-phases).
- **`host/`**: the only place that calls `pi.on` and `pi.registerCommand`. Each handler delegates to
  the `SessionRegistry` (`session/registry.ts`); from the rest of `session/`, `host/` imports only
  the `ExtensionServices` and `SessionNavigation` types (`npm run lint` enforces this).

## Turn phases

Each prompt gets one `Turn` (`session/turn.ts`), which holds its before-turn checkpoint and one
phase:

| Phase        | Meaning                                                                          | Next                                         |
| ------------ | -------------------------------------------------------------------------------- | -------------------------------------------- |
| `opening`    | Started; the before-snapshot is not running yet                                  | `capturing`, `ready`, `finalizing`, `closed` |
| `capturing`  | The before-snapshot is running (past its deadline, the agent runs too)           | `ready`, `finalizing`, `closed`              |
| `ready`      | Holds its checkpoint until `agent_end`                                           | `finalizing`, `closed`                       |
| `finalizing` | `agent_end` claimed it; only its finalize takes the checkpoint                   | `closed`                                     |
| `closed`     | Finalized, or abandoned (a new prompt, a session start or shutdown came instead) |                                              |

The phase is per turn, not per session, because turns overlap: after a slow snapshot one turn can
still be finalizing, and another capturing, when the next starts. `SessionState` therefore names
the latest turn (`turn`), the one whose before-snapshot is running (`capture`) and the last
finalize (`finalize`). A checkpoint belongs to the `Turn` that captured it. A prompt started again
from the same leaf before any run (it was aborted and sent again, or OMP repeats
`before_agent_start` because the base system prompt changed meanwhile) gets a new `Turn` and a new
snapshot, over the same index: files the user edited in between must not count as the turn's. If the
first snapshot is still running, the new one waits for it, and tool calls wait for both.

OMP stops waiting for `before_agent_start` after 30 s and runs the turn, which can then still be
`opening` when git hangs. Its first tool call, or its `agent_end`, rules the snapshot out: the turn
is recorded session-only.

A run with no prompt of its own (`/retry`, an agent-initiated wake) sends no `before_agent_start`:
its `agent_start` opens the `Turn`, unless it continues one still open. OMP does not wait for that
handler, so tool calls also wait while such a turn is `opening`, within their usual limit. Nor does
it queue `tool_call` behind the extension's running handlers, as it does `agent_start`, so the run's
first tool call can come before its turn. A tool called with no turn open therefore rules out the
snapshot of a turn the next `agent_start` opens: the snapshot could already hold the tool's edits.

The host's agent loop is separate and one per extension copy: `flags.run` is `idle`, `open`, or
`held` (between loops of one run, for a continuation). OMP sends no `agent_end` for a run that `/new`
or `/resume` cuts off, so the switch itself sets `idle`; a fork leaves the run going.

OMP also announces a continuation while a background job or subagent runs, so the turn is `held`
until its result is handled; after a user interrupt it does not, and the turn ends at once. The
user's edits while it is held land in the after-snapshot with the job's: the two cannot be told
apart, and ending the turn at the reply would leave the job's edits in no turn.

Shutdown ends a turn still `held`, then waits up to 1 s for the turns still finalizing. One recorded
by then keeps its file undo after a restart; a later one releases its checkpoint. OMP stops waiting
for the shutdown handler after 2 s, and the releases that follow need the rest. A turn whose run is
still `open` is dropped: OMP stops the agent only after the handler, so its files may still change.

`Turn`'s methods and `agentEnd` (`session/turn-end.ts`) are never `async`: ending the run, claiming
the turn and registering its finalize are one step an `await` must not split. `npm run lint`
enforces this (`eslint.config.mjs`: the `synchronous(...)` entries).

## Snapshot behavior

What users see of this is in the README ("Usage" and "What gets stored and what isn't restored");
this is how it works.

### Snapshot modes

- **Git mode.** Snapshots go to a separate store at `<storeRoot>/repos/<sha256(commonDir)>.git`,
  shared by linked worktrees (see [Git-mode snapshot store](#git-mode-snapshot-store)). `HEAD`,
  branch refs and the real index are never touched.
- **Private-Git mode.** A non-Git workspace gets an isolated repository at
  `<storeRoot>/repos/<sha256(cwd)>.git` with the workspace as its worktree, snapshotted through the
  same alternate-index engine. It is seeded with the built-in ignore list so churn is bounded. The
  store root and `repos/` are created `0700` and the repository sets `core.sharedRepository=0600`.
- **Session-only fallback.** With no Git binary, when store setup fails, or when `git rev-parse`
  fails for any reason but "not a git repository" (timeout, dubious ownership: Private-Git there
  could ignore an enclosing repository's `.gitignore`), only the session moves; the user is
  notified once per session. A failed `git rev-parse` in a folder that itself holds a `.git`
  directory is the exception: that directory is used as the repository (`store/discovery.ts`).
  Store setup and an unresolvable repository are retried at the start of every turn (no Git binary
  and refused workspaces are not), and several processes setting up the same new store retry
  instead of failing. A non-Git home directory (or any folder above it), a filesystem root, the OS
  temp directory and the shared temp roots (`/tmp`, `/var/tmp`, `%SystemRoot%\Temp`) are refused
  outright (`store/private-store.ts`); only the folders themselves, not their subfolders. Other
  users' homes and other shared folders are not recognized. A store an earlier version created for
  one of them is evicted once idle for 24 hours.

In an unborn repository (no commit yet), the checkpoint index is seeded from the first snapshot's
own tree and the index lease is kept until `HEAD` is born, so later turns reuse the stat cache
instead of re-hashing the workspace.

### Snapshot timing

`/undo` and `/redo` first wait for the agent to become idle, with no limit. The waits below each have
one; hosts embedding the extension can change the defaults. Each stays under OMP's 30 s limit on
extension handlers, so a very large or slow workspace cannot time the extension out. A prompt sent
during an undo or redo is the exception: its waits add up (25 s, then 3 s for its own snapshot, plus
resolving the repository). If OMP stops waiting for it, the turn is at worst recorded session-only.

| What waits                                                                                | Limit              | When the limit is reached                                                                                                                                |
| ----------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompt start (`before_agent_start`) and turn end (`agent_end`), for an in-flight snapshot | 3 s                | The snapshot keeps running in the background; the turn's undo boundary is recorded when it finishes.                                                     |
| `/undo` and `/redo`, for an in-flight snapshot or any session's unfinished after-snapshot | 3 s per wait       | Nothing changes; the command says to try again shortly instead of acting on a half-recorded state.                                                       |
| Each tool call, for the turn's before-snapshot                                            | 25 s per tool call | The tool runs; the snapshot is discarded and the turn is recorded session-only, so `/undo` moves the conversation back and says files were not restored. |
| Prompt start (`before_agent_start`), for a running `/undo` or `/redo`                     | 25 s               | The turn starts, but its before-snapshot, and with it the turn's tool calls, still wait for the command.                                                 |
| Turn end (`agent_end`), for the after-snapshot and history write                          | 25 s               | They finish in the background.                                                                                                                           |
| Shutdown (`session_shutdown`), for unfinished after-snapshots and history writes          | 1 s                | After a restart, `/undo` moves the conversation back over those turns but cannot restore their files.                                                    |

A before-snapshot never starts while an undo or redo runs in any session of the process: it would
record half-restored files as the pre-turn state. A run with no prompt of its own holds only its
tool calls for that, not its `agent_start` handler: OMP delivers the undo's own
`session_before_tree` after that handler, so each would wait for the other. Such a run, and a prompt
that outwaited the command, keeps the leaf it started from: if the undo then moves the conversation,
undoing that turn restores the right files but lands on the undone branch.

The host decides which of the two wins. OMP 19.4.6 hands the prompt back once the undo moved the
session. Pi's terminal UI starts no typed prompt while a command runs, so there only RPC and SDK
clients can overlap the two: Pi 1.11.0 then refuses to move the session, so the undo puts its files
back, reports that it was cancelled, and the prompt starts from there; Pi 0.73.1 moves the session,
and the prompt starts where the undo landed.

Tools wait because a tool that edits a file before Git has read it would make the snapshot record
the edit as the pre-turn state; recording the turn session-only is safer than restoring a wrong
baseline. A turn whose snapshot only finishes after the next turn has started (in any session of
the process: after `/new` or `/resume` the sessions share the workspace) keeps its conversation
boundary but loses file restoration for that turn alone (its snapshot already contains the next
turn's edits); the turns before and after it stay restorable.

### Session history file

Completed checkpoints and the undo/redo cursor are saved per session in the store, so a resumed
session keeps both `/undo` and `/redo`. If that metadata is missing or unusable, completed turns
are reconstructed from the active session branch as session-only checkpoints, with a warning
(`history/reconstruct.ts`). The file is capped at 4 MiB, roughly 9,000 Git turns: a session that
outgrows it keeps the checkpoint at the cursor and drops the oldest turns first; their snapshots
stay until retention removes the session.

Linked worktrees share a store, so a session used in several has one file for all of them: the turns
of the worktree saved last at the top level, where 1.8.1 and older read them, the others' in
`otherWorktrees`. A load takes the turns of its own worktree and every save writes the others' back,
without their redo. When the file is full they are dropped first. A process that has the session open
in one worktree while another process saves it in a second one still overwrites that save.

OMP 18.20+ moves a session it cannot keep writing (another live process holds its file, or the
file changed on disk) to a new session id with no event; the new header's `continuationOf` names
the old id, and `/resume` of the old session opens the copy. Every handler reads the id through
`liveSessionId` (`session/controller.ts`): a record still filed under the old id moves to the new
one, with its turn in flight, and `SessionNavigation.rekey` copies its history refs into the new
namespace and saves under the new id from then on. A switch (`/resume`) into a copy of a session
being left is not a move: `liveSessionId` never refiles the record of the switch's source (from
`session_before_switch`) or of any session whose release (`releaseLeftSession`) is still waiting
out its last turn (`leavingSessions`); the copy loads its stored history instead, without a turn
still finalizing. Resuming a session drops it from `leavingSessions`, so a move of it is followed
again, and a release that finds its record moved leaves it to the new id. A cancelled switch
announces nothing, so its source is dropped at the next turn start; until then a move is not
followed, and a move inside the turn the switch was cancelled in loses that turn's file
checkpoint. A copy resumed without history of its own
adopts the old id's file (`SessionHistoryStore.load`), up to its cursor and only while its turns
are on the copy's branch, since the old session's process may have gone on. Refs are copied, never
moved: the old session keeps its history. The move is noticed at the next event or command; an
idle process keeps beating the old id's liveness marker until then (or until it exits), which only
delays that history's expiry. Until its first write the host has not moved a resumed session, so
an `/undo` there still saves to the old id's file, which another process may also own.

OMP's `/move`, `/wt` and `!cd` change `ctx.cwd` and keep the session, again with no event, so
`SessionState.backend` records the folder it was resolved for. At a turn start, `/undo` or `/redo`
in another folder, `followFolder` (`session/controller.ts`) rebuilds the navigation there: earlier
turns are session-only, the old folder's stored history keeps its turns but loses its redo, and its
liveness marker is released. Moving within one worktree keeps the navigation. While the old folder's
last turn is still finalizing after 3 s, a new turn is recorded session-only, a command refuses, and
the next one tries again. A turn is always recorded in the navigation of the folder it started in.

Before restoring files, `/undo` and `/redo` save a restore intent next to the history. On the next
load `session/recovery.ts` checks whether the restore patch still applies from either snapshot:
from the source means nothing changed, from the target moves the cursor, from neither leaves the
cursor and warns with the store and both hashes. Loading never writes the worktree.

### Links in the worktree

Git for Windows treats a junction (`mklink /J`) as a plain directory: `add -A` snapshots the files
it points at, and `git apply` writes and deletes through it without its "beyond a symbolic link"
check firing. Before `git apply --check`, `applyPatch` (`snapshot/restore.ts`) passes every path
the restore touches to `pathsBeyondLinks` (`snapshot/restore-scope.ts`), which `lstat`s each
directory above it inside the worktree, once per directory (Node reports junctions as symlinks).
Any link there makes the result `linked`, unless the same patch deletes or replaces that symlink
(a folder swapped for a link, or the reverse): then git unlinks it before writing below it. On
`linked` nothing is written, and the check-only probe of
`session/recovery.ts` does not count the restore as applicable. The path itself is not checked, so
a tracked symlink is still restored as a link. A runner without `cwd` gets the worktree from
`git rev-parse --show-toplevel`. The scan reads the disk once: a link created between it and
`git apply` is not caught (git's own check still covers real symlinks). Capture is unchanged.

### Hunks applied at an offset

`git apply` matches a hunk at the nearest place its lines appear, so after the user edits a
turn's lines a repeated block elsewhere in the file can match instead. The check runs with `-v`
and `misplacedHunkPaths` (`snapshot/restore-scope.ts`) diffs each file with an offset hunk
against the source snapshot: the restore proceeds only when the user's changes leave every hunk's
lines intact and shift them by exactly git's offset, otherwise it is a `conflict` naming the file.
A hunk that matched at its own line is not re-checked.

### Subagents

Subagent sessions (the `task` tool, eval `agent()`, `/tan` clones) run in the same process with
their own copy of the extension. They cannot be undone, so that copy captures no snapshots, writes
no history, never delays a subagent's tool calls, and answers `/undo`/`/redo` with a warning. A
subagent's edits in the parent's workspace land in the running parent turn's after-snapshot. This
needs `ctx.agent` (OMP 18.3.2+); older hosts checkpoint subagent sessions like any other.

### Runtime action state

While running, the extension publishes normalized Undo/Redo action state for external clients in a
private process-scoped directory, `~/.omp/omp-undo-redo/runtime/<pid>/` (root overridable with
`OMP_UNDO_REDO_RUNTIME_DIR`). It is shared by every session of the process (for example several
ACP sessions) under one runtime ID and removed when the last of them shuts down. Session filenames
use SHA-256 session namespaces; state holds action availability, selected leaf, navigation
revision and the latest action result. Per-session writes larger than 64 KiB are skipped.
Publication is observational and never adds file restoration to session-only mode. A
`runtime/<pid>/` without a `runtime.json` marker is never replaced or deleted
(`runtime-dir-foreign`). The marker records the writer's hostname and runtime scope (boot, plus PID
namespace on Linux, as owner leases do). Only a marker from this host and scope is pid-probed: such
a `runtime/<pid>/` is replaced by the process now holding that pid, and reaped once the pid is
gone. One from another scope (a container sharing `~/.omp`, a previous boot) or without a scope
is replaced or reaped only once its marker and directory are both 24 h old; another host's never.
The sweep renames a directory aside before deleting it and puts it back if its marker changed
meanwhile, so a fresh directory a recycled pid just installed is never deleted.

## Storage maintenance

What users see of this is in the README ("What gets stored and what isn't restored" and
"Configuration"); this is how it works.

### Git-mode snapshot store

Snapshot commands run against the user's repository (its `HEAD`, config, `.gitignore`,
`info/exclude` and attributes, with `core.autocrlf` off), but new objects are written to the store
(`GIT_OBJECT_DIRECTORY`), refs under `refs/omp-undo-redo/` live only there, and the user's objects
are borrowed through `GIT_ALTERNATE_OBJECT_DIRECTORIES` instead of copied (`store/git-store.ts`).

The extension's own directories inside the worktree (the store root, its `repos/` and the runtime
root; a home directory that is a Git repository, or `OMP_UNDO_REDO_STORE_DIR`/
`OMP_UNDO_REDO_RUNTIME_DIR` set inside one, puts them there) are left out of every snapshot with
literal `:(exclude)` pathspecs, and index entries for them (a `HEAD` that tracks them) are dropped.
Restores pin every path under them to its state in the source snapshot, so snapshots taken before
this exclusion existed cannot rewrite the store either.

A folder `git add -A` cannot open (no permission, a path past `MAX_PATH` under `core.longpaths=false`)
only draws a warning and exit 0, and its index entries are dropped or left stale. The snapshot
records it as an unreadable directory marker, and restores pin the folder and every path under it
the same way, in both directions, and report it as not restored.

In a sparse checkout (Git 2.34+), snapshots also cover what is on disk outside it. The files it
leaves out keep their `HEAD` entry, marked skip-worktree in the temporary index so that
`git add --sparse` does not take them for deleted. A file is one of those when it is missing from
disk and the user's own index has that mark on it. The marks hold for one set of patterns: when they
change, the next snapshot starts a new index (`sparseCheckout`, `markAbsentEntries` in
`snapshot/tree.ts`).

In a partial clone with a sparse checkout, snapshots name the files outside it without holding them:
git would download each one the moment it looked for it. So there `write-tree` runs with
`--missing-ok`, `read-tree` runs inside the store, which has no remote to fetch from, and the store's
gc counts the missing files as promised by a remote (`isPartialClone` in `store/git-store.ts`).
Because `--missing-ok` also hides a file the store's gc has deleted, a reused index is checked for
those separately.

A nested repository is recorded as a gitlink, or a marker when it has no commit, never its files.
Restores pin every path under one that either snapshot saw, so a turn that adds or removes its
`.git` cannot make undo delete its files. For files moved out of one, the before-snapshot keeps in
memory the identity (device, inode, times) of every file inside, except in folders named in the
built-in ignore list. An added file with such an identity that left its old place is recorded as a
marker in the after-snapshot, and restores pin it too (`snapshot/nested-files.ts`).

Each capture copies into the store every snapshot object the user's `HEAD` does not reach (content
of a reset or amended commit, a staged-then-dropped file, an old version a file was reverted to),
and before every store gc the extension packs every snapshot object `HEAD` then does not reach into
a kept pack of the store (`objects/pack/*.keep`, rebuilt at each gc so expired snapshots are still
reclaimed; `store/pinning.ts`). Neither the repository's normal `git gc` nor
`git reflog expire --expire=now --all && git gc --prune=now` can therefore break a checkpoint.
Content `HEAD` reached at capture time stays shared until a store gc finds `HEAD` no longer
reaching it, so capture never copies the repository; rewriting that history and pruning it before
then (`git filter-repo` and BFG do both in one run) loses it.

### Retention and liveness

"In use" is enforced across processes: every history load/save touches a liveness marker
(`.active.<sessionHash>`, fresh for 24 hours or a shorter retention, but at least 30 minutes) in the
shared history directory, a background interval re-asserts it for all locally active sessions every
10 minutes, and retention sweeps skip any session with a fresh marker — including sweeps started by
another process sharing the same repository or store. The marker names its writer (pid and runtime
scope: boot, plus PID namespace on Linux); a stale marker whose writer shares this process table and
is not proven gone (ESRCH) counts as live, so an owner suspended or asleep on the same machine keeps
its history, as does a marker hidden by any error other than a missing marker or history path
(`ENOENT`, `ENOTDIR`). Another container's or machine's marker ages by mtime alone. A session left by
a switch has that claim cleared and ages by mtime again. Expired `*.expired.json` tombstones are
pruned after twice the retention period (default 4 days) so the history directory does not grow
without bound.

In Git workspaces, expiration removes the session's history refs under
`refs/omp-undo-redo/history/<sessionHash>/` and its history file inside the repository's snapshot
store. The store gets the same retention sweep and eviction as a private repository. In non-Git
workspaces, Private-Git mode expires the session's refs and history file inside the private
repository.

The first session start of every OMP process also sweeps _every_ store under `<storeRoot>/repos/`,
not only the current workspace's, so a workspace that is never reopened still has its dormant
history expired; any store that lost refs this way then gets a background
`git gc --prune=1.hour.ago`, which deletes the expired snapshot objects while sparing objects a
concurrent capture wrote in the last hour. A process that stays open repeats the sweep every 12
hours (every quarter of the retention when that is under two days, never more often than every 10
minutes), dropping each store's cached expiry first.

### Garbage collection

Every gc here prunes with `--prune=1.hour.ago`: every OMP process working in the same folder, or
in a repository and its linked worktrees, shares the store, so another one may be mid-capture.

- **Private-Git store.** After every 20 captured snapshots (and on shutdown, when captures are
  due) a background `git gc --auto --prune=1.hour.ago` runs: git repacks only past its own limits
  (more than 6700 loose objects, or 50 packs), and then packs just the loose objects unless the
  pack limit was hit, so its cost follows what was written since, not the size of the store.
- **Git-mode store.** Its capture-threshold check runs the full gc only once the store crosses
  git's own `gc --auto` limits (more than 6700 loose objects, or 50 packs without a `.keep`): any
  repack there must first re-pin the store's copies of objects the repository also holds, so it
  cannot hand the decision to `git gc --auto`.

Every full gc (the sweep's, and a Git-mode store's) is preceded by a standalone
`git prune --expire=1.hour.ago`: gc prunes only after it repacks, so a store whose repack never
finishes (killed at its 15-minute ceiling, or on Windows with the terminal) still has its expired
snapshots and the stale `tmp_*` files of killed repacks deleted. Before both, loose objects a power
cut left empty are deleted: a single one fails every prune and gc.

Every one of these runs through `GcQueue`, which holds the store's lock
(`<store>/objects/info/omp-undo-redo-maintenance.lock`, `store/maintenance/lock.ts`) from the first
step to the last, so one process at a time maintains a store and a new maintenance job only has to
be scheduled there. Eviction holds it while it renames a store. A process that finds the lock held
skips the store rather than waiting. The lock names its holder's pid and process table (machine,
boot, PID namespace): a killed holder is replaced at once if it named this process table and its pid
is free, any other once the lock is 2 hours old by the clock of the store's own filesystem, since
machines sharing a store may disagree on the time. On a full disk, which maintenance is there to
free, and in a store abandoned before it had an `objects/info`, the work runs without a lock unless
another process holds one. Any other failure to write the lock skips the store.

The lock is a directory with one file in it, named by its holder's random id. A process prepares
such a directory beside it and renames it into place, which fails while the lock has a file in it.
A dead holder's file is deleted by its own name and the directory only by `rmdir`, so neither a late
cleanup nor a late release can remove another holder's lock.

Three rules are deliberately not the lock's:

- **Captures** cannot wait out a gc that may take an hour; the prune window and the pins pack cover
  them.
- **Store setup** has its own rule (`setupState`): a store without its setup marker counts as
  abandoned after 10 quiet seconds. Launches racing on a new store already serialize on git's
  `config.lock` and write the same values.
- **Eviction's 24 idle hours** ask whether the workspace is gone for good, not who is running.

`git prune` never deletes packed objects, so every deletion of a store's refs (expiry, redo
invalidation, a discarded capture, stale-owner cleanup) first writes
`<store>/omp-undo-redo/gc-pending`. A gc claims it as `gc-pending.running` (unless a claim already
exists, in which case the mark stays) and deletes the claim only once it finishes. The boot sweep
(even with `OMP_UNDO_REDO_RETENTION_DAYS=0`) gcs every store holding either file, a cruft pack, or
objects without a single ref: a gc the exiting process cut short or never started is retried by
the next launch. An expiry whose gc is skipped because the store is locked writes the mark again,
since the running gc may have claimed the first one before the refs were deleted.

### Eviction

Stale stores whose workspace (Private-Git) or repository (Git mode) has disappeared are evicted
conservatively: the source must read as missing on two checks moments apart, the store must be
idle for at least 24 hours (owner leases and session heartbeats count as activity), and no
capture, finalization, or `git gc` may be in flight. Eviction renames the store to
`<hash>.git.evicted-<timestamp>` and removes its contents only after 7 days, so a transient mount,
lock, or permission hiccup can never cost undo history.

Two kinds of store are evicted without a missing source, once idle for the same 24 hours: one whose
setup never finished and that holds no refs (it names no source), and a Private-Git store of a
workspace that is now refused (see [Snapshot modes](#snapshot-modes)).

Each launch records two stamps in the store's `config`, which earlier stores receive the next time
they are opened:

- `omp-undo-redo.host`: the machine that last opened the store, a hash of its persistent host ID
  and hostname. A sweep skips stores stamped by another machine, since on a store root shared
  between machines (an NFS/SMB home, WSL and Windows) a path missing on one may be live on the
  other. Two machines that share both the host-id file and the hostname (see the
  [host-id warning](./troubleshooting.md#inspecting-and-deleting-checkpoint-refs-by-hand)) still
  look like one.
- `omp-undo-redo.volume`: the source's device and how many levels up its mount root is. A missing
  source counts as gone only while that mount root is mounted (it holds another device than its
  parent, or is an existing filesystem root), so an unplugged drive or unmounted mount point keeps
  its store. On Windows the device is the volume serial, so another volume given the same drive
  letter does not count; POSIX device numbers can change across reboots and are not compared.

A store stamped with a host but no volume (unreadable at setup) is kept while its source is missing,
until a launch records one. A store not yet stamped is judged as before: its source counts as gone
when the path's filesystem root exists (a drive letter or UNC share on Windows; never a `/…` path
there). A store whose `config` cannot be read is kept.

A store stamped by another machine (or by this one before its hostname or host-id file changed) is
never evicted here; see
[Snapshot stores of another machine](./troubleshooting.md#snapshot-stores-of-another-machine). To
put back a store already set aside, see
[Recovering a store set aside by eviction](./troubleshooting.md#recovering-a-store-set-aside-by-eviction).

### Checkpoint refs and owner leases

Pending full-mode checkpoints initially use owner-scoped v2 refs:

```text
refs/omp-undo-redo/v2/<ownerId>/<checkpointId>/before
refs/omp-undo-redo/v2/<ownerId>/<checkpointId>/after
```

After a turn completes, both refs are atomically promoted to the resumable namespace:

```text
refs/omp-undo-redo/history/<sessionHash>/<checkpointId>/before
refs/omp-undo-redo/history/<sessionHash>/<checkpointId>/after
```

`<checkpointId>` is 16 hex characters. Refs are loose files under the snapshot store's `refs/`,
which sets `core.longpaths` for its own refs, so the repository path does not limit them; only the
extension's Git ever reads the store. Older versions used `v2/<ownerId>/<sessionHash>/<uuid>`;
those refs are still recognized and cleaned up.

The extension publishes a lease in the store before it creates a v2 ref and refreshes the lease's
mtime every hour while it runs (`store/owners.ts`). A later runtime automatically removes an
owner's temporary v2 refs when its lease is valid and either:

- has the same persistent host ID, hostname, and runtime scope, and its PID probe returns
  `ESRCH`; or
- differs in host ID, hostname, or runtime scope (a remote owner: another machine, a regenerated
  `host-id` file, or a reboot) and has gone 7 days without a refresh.

The 7-day rule compares the scanning runtime's clock with the lease mtime the owner wrote, so an
owner suspended, clock-skewed or unable to refresh for 7 days can be reaped while still alive. Only
its v2 refs go: a turn running at the time, or one whose promotion failed. `/undo` and `/redo`
check such a checkpoint's refs before restoring; once a ref is gone or moved, the turn becomes a
session-only hole (`checkpoint_removed`) and navigation moves past it instead of failing on
snapshots a later gc prunes. This applies even while gc has not pruned the snapshots yet: refs
are the durable record, and restoring from objects that survive by chance would let a transient
Git failure decide whether a turn is kept.

On Linux, the runtime scope binds cleanup to both the current kernel boot ID and PID namespace,
preventing a container or WSL process outside that namespace from being mistaken for a dead local
process. If that scope cannot be resolved, automatic cleanup is disabled while v2 checkpointing and
graceful cleanup continue. On Windows and macOS it binds cleanup to the OS boot ID (the registry's
`PrefetchParameters\BootId`, `kern.bootsessionuuid`), so a pid an earlier boot recorded is not
probed against this boot's processes; if that cannot be read, the scope is the same for every boot,
as in earlier versions, and such a pid reused by a live process keeps its refs until that process
exits. Current, live, recently refreshed remote, malformed, future-version, unreadable, and
otherwise uncertain owners are preserved. Existing ownerless refs and completed
history refs are never stale-runtime cleanup candidates. Automatic maintenance runs once per
runtime and repository, in the background, with bounded Git operations; maintenance failure does
not block checkpoint creation or commands.
