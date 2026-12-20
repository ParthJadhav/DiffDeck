import type { CommentExportRecord, NoteIntent } from "./commentExport.js";
import type { ReviewCommentStatus } from "./reviewSession.js";

export type NoteFilter = "all" | ReviewCommentStatus;
export type LabelFilter = "all" | NoteIntent | "unlabelled";

/** Labels cover the full review. The status tabs count notes within the chosen label. */
export function filterNotes(
  comments: readonly CommentExportRecord[],
  label: LabelFilter,
  filter: NoteFilter,
) {
  const labels: Record<LabelFilter, number> = {
    all: comments.length,
    blocking: 0,
    nit: 0,
    fyi: 0,
    unlabelled: 0,
  };
  const counts: Record<NoteFilter, number> = { all: 0, open: 0, resolved: 0, stale: 0 };
  const byFile = new Map<string, CommentExportRecord[]>();
  for (const comment of comments) {
    const intent = comment.intent ?? "unlabelled";
    labels[intent]++;
    if (label !== "all" && intent !== label) continue;
    const status = comment.status ?? "open";
    counts.all++;
    counts[status]++;
    if (filter !== "all" && status !== filter) continue;
    const group = byFile.get(comment.filePath);
    if (group == null) byFile.set(comment.filePath, [comment]);
    else group.push(comment);
  }
  return { labels, counts, groups: [...byFile] };
}
