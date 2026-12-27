import { manualRestoreMessage } from "../shared-texts.js";
import type { ActionId, ManualRestore } from "../types.js";

export const HISTORY_EXPIRED_NOTICE =
  "Undo/redo file history for this session expired due to inactivity.\nSession navigation still works, but file changes cannot be restored.";

export const HISTORY_UNLOADABLE_NOTICE =
  "Undo/redo file history for this session could not be loaded.\nSession navigation still works, but earlier file changes cannot be restored.";

export const HISTORY_MOVED_NOTICE =
  "This session moved to another folder: file changes of its earlier turns cannot be restored here.\nSession navigation still works.";

export function recoveryCompletedNotice(id: ActionId): string {
  return `The /${id} interrupted by the last exit had already restored the files; undo history now matches them.`;
}

export function recoveryPartialNotice(id: ActionId, restore: ManualRestore): string {
  return `The /${id} interrupted by the last exit left files partly restored; undo history was left as it was.${manualRestoreMessage(id, restore)}`;
}
