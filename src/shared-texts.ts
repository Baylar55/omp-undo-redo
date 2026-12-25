import type { ActionId, FileCheckpointUnavailableReason, ManualRestore } from "./types.js";

interface UnavailableTexts {
  /** Ends an /undo or /redo result: "... files were not restored because ". */
  result: string;
  /** The warning shown when the file protection is lost. */
  notice: string;
}

function turnLost(cause: string): string {
  return `Undo cannot restore this turn's file changes: ${cause}\nSession navigation still works. Shown once per session for each cause.`;
}

function sessionLost(cause: string): string {
  return `${cause}\nSession navigation still works, but file changes cannot be restored.`;
}

/** One turn lost its checkpoint; both texts name the cause alike. */
function turnReason(cause: string): UnavailableTexts {
  return { result: cause, notice: turnLost(cause) };
}

/** The whole session lost file protection; `cause` follows "the". */
function sessionReason(cause: string): UnavailableTexts {
  return { result: `the ${cause}`, notice: sessionLost(`The ${cause}`) };
}

/** Pinned to this version's tag: the steps on main may describe a newer store.
 *  The tag is always `v` + package.json's version (test/shared-texts.test.ts). */
export const TROUBLESHOOTING_URL =
  "https://github.com/Baylar55/omp-undo-redo/blob/v1.8.1/docs/troubleshooting.md";

/** How to finish a restore by hand; continues a message about /`id`. */
export function manualRestoreMessage(id: ActionId, restore: ManualRestore): string {
  const edits = restore.savedEdits
    ? ` The steps overwrite your own later edits to these files; copies that still have them are in ${restore.savedEdits}`
    : "";
  return ` Restore them by hand from the snapshots in ${restore.storeDir}: ${restore.sourceHash} (before the /${id}) and ${restore.targetHash} (its result). Steps: ${TROUBLESHOOTING_URL}#restoring-files-after-an-interrupted-undo-or-redo${edits}`;
}

/** Every user-facing text for a reason. Rows spelled out in full word the
 *  warning, shown as it happens, differently from the later result. */
export const UNAVAILABLE_TEXTS: Record<FileCheckpointUnavailableReason, UnavailableTexts> = {
  git_unavailable: {
    result: "Git was unavailable when the checkpoint was created.",
    notice: sessionLost("Git is not available."),
  },
  not_repository: {
    result: "the working directory is not a Git repository.",
    notice: turnLost("the working directory is no longer a Git repository."),
  },
  repository_unresolvable: sessionReason("Git repository could not be resolved."),
  invalid_head: turnReason("the Git repository has an invalid HEAD."),
  before_snapshot_failed: turnReason(
    "the file snapshot before this turn failed or was still running when the turn started.",
  ),
  before_ref_failed: turnReason("the file snapshot taken before this turn could not be saved."),
  after_snapshot_failed: turnReason("the file snapshot after this turn failed."),
  after_ref_failed: turnReason("the file snapshot taken after this turn could not be saved."),
  file_history_gap: turnReason("the next turn started before this turn's file snapshot finished."),
  resumed_checkpoint_unavailable: turnReason("the resumed turn has no usable file checkpoint."),
  checkpoint_removed: {
    result: "this turn's file snapshot was removed from the snapshot store.",
    notice: turnLost("its file snapshot was removed from the snapshot store."),
  },
  private_repository_unavailable: sessionReason(
    "private snapshot repository could not be initialized.",
  ),
  store_unavailable: sessionReason(
    "snapshot store for this Git repository could not be initialized.",
  ),
  unsafe_workspace: {
    result: "file snapshots are disabled in a home directory, drive root, or temp directory.",
    notice: `${sessionLost("File snapshots are disabled in a home directory, drive root, or temp directory: they would copy its private files.")} Start OMP in a project folder to enable them.`,
  },
};
