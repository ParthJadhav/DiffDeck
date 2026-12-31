import type { CommentExportRecord, NoteIntent } from "./commentExport.js";
import type { UncheckedNotes } from "./noteChecks.js";
import type { ReviewCommentStatus } from "./reviewSession.js";

export type NoteFilter = "all" | ReviewCommentStatus;
export type LabelFilter = "all" | NoteIntent | "unlabelled";

/**
 * Search first, then count labels across matches and statuses within the chosen label.
 * Unchecked notes have no known status yet, so only All counts and lists them.
 */
export function filterNotes(
  comments: readonly CommentExportRecord[],
  label: LabelFilter,
  filter: NoteFilter,
  query = "",
  unchecked?: UncheckedNotes,
) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const labels: Record<LabelFilter, number> = {
    all: 0,
    blocking: 0,
    nit: 0,
    fyi: 0,
    unlabelled: 0,
  };
  const counts: Record<NoteFilter, number> = { all: 0, open: 0, resolved: 0, stale: 0 };
  const byFile = new Map<string, CommentExportRecord[]>();
  for (const comment of comments) {
    if (terms.length > 0) {
      const text = `${comment.filePath} ${comment.body}`.toLowerCase();
      if (!terms.every((term) => text.includes(term))) continue;
    }
    labels.all++;
    const intent = comment.intent ?? "unlabelled";
    labels[intent]++;
    if (label !== "all" && intent !== label) continue;
    const status = unchecked?.has(comment.id) ? null : (comment.status ?? "open");
    counts.all++;
    if (status != null) counts[status]++;
    if (filter !== "all" && status !== filter) continue;
    const group = byFile.get(comment.filePath);
    if (group == null) byFile.set(comment.filePath, [comment]);
    else group.push(comment);
  }
  return { labels, counts, groups: [...byFile] };
}
