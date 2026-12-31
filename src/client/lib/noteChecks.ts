import type { FileDiffMetadata } from "@pierre/diffs";
import type { DiffFileSummary } from "../../server/protocol.js";
import type { CommentExportRecord } from "./commentExport.js";
import { hasTextDiff } from "./fileFilters.js";
import { reconcileCommentAnchors } from "./reviewSession.js";

/** `checking` waits for the file's diff; `failed` means that diff did not load. */
export type NoteCheck = "checking" | "failed";

/** Notes saved as stale only because their file changed, by note ID. */
export type UncheckedNotes = ReadonlyMap<string, NoteCheck>;

export interface NoteChecks {
  checkingPaths: string[];
  failedPaths: string[];
  notes: UncheckedNotes;
}

// Shared, so loading diffs does not rebuild the handoff when no note is waiting.
const nothingUnchecked: UncheckedNotes = new Map();

/**
 * A refresh marks every line note in a changed file stale until the new diff
 * shows where its line went. These are the notes still waiting for that answer.
 * Files that left the review or have no text diff cannot answer, so their notes
 * are stale for certain.
 */
export function getNoteChecks(
  comments: readonly CommentExportRecord[],
  files: ReadonlyMap<string, DiffFileSummary>,
  fileDiffs: Readonly<Record<string, FileDiffMetadata>>,
  fileDiffErrors: Readonly<Record<string, string>>,
): NoteChecks {
  const notes = new Map<string, NoteCheck>();
  const checkingPaths = new Set<string>();
  const failedPaths = new Set<string>();
  for (const comment of comments) {
    if (comment.status !== "stale" || comment.scope === "file") continue;
    const path = comment.filePath;
    const file = files.get(path);
    if (file == null || !hasTextDiff(file)) continue;
    if (Object.hasOwn(fileDiffs, path)) {
      // The review applies a loaded diff one render later; do not flash "stale" before it does.
      const [settled] = reconcileCommentAnchors([comment], fileDiffs, "");
      if (settled !== comment) notes.set(comment.id, "checking");
    } else if (Object.hasOwn(fileDiffErrors, path)) {
      notes.set(comment.id, "failed");
      failedPaths.add(path);
    } else {
      notes.set(comment.id, "checking");
      checkingPaths.add(path);
    }
  }
  return {
    checkingPaths: [...checkingPaths],
    failedPaths: [...failedPaths],
    notes: notes.size > 0 ? notes : nothingUnchecked,
  };
}
