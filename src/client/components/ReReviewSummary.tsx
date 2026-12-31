import type { CommentExportRecord } from "../lib/commentExport.js";
import type { UncheckedNotes } from "../lib/noteChecks.js";
import { Button } from "./ui/button.js";

export function ReReviewSummary({
  comments,
  onRemoveStatus,
  onRetryChecks,
  unchecked,
}: {
  comments: readonly CommentExportRecord[];
  onRemoveStatus: (status: "resolved" | "stale") => void;
  onRetryChecks: () => void;
  unchecked: UncheckedNotes;
}) {
  const counts = { checking: 0, failed: 0, open: 0, resolved: 0, stale: 0 };
  for (const comment of comments) counts[unchecked.get(comment.id) ?? comment.status ?? "open"]++;
  const { checking, failed, resolved, stale } = counts;
  const settled = stale > 0 || resolved > 0;
  if (!settled && checking === 0 && failed === 0) return null;
  const canDeleteStale = stale > 0 && checking === 0;
  return (
    <section
      aria-label="Re-review summary"
      className="rounded-md border border-border bg-muted/30 p-2 text-[11px]"
    >
      <p className="font-semibold text-foreground">Re-review update</p>
      {checking > 0 ? (
        <p className="mt-0.5 text-muted-foreground">
          Checking {checking} {checking === 1 ? "note" : "notes"} against the latest diff…
        </p>
      ) : null}
      {failed > 0 ? (
        <p className="mt-0.5 text-muted-foreground">
          {failed} {failed === 1 ? "note" : "notes"} not checked because the diff did not load.
        </p>
      ) : null}
      {settled ? (
        <p className="mt-0.5 text-muted-foreground">
          {stale} stale · {resolved} resolved. Unique moved lines are re-anchored automatically.
        </p>
      ) : null}
      {failed > 0 || canDeleteStale || resolved > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {failed > 0 ? (
            <Button variant="outline" onClick={onRetryChecks} className="h-7 text-[10.5px]">
              Retry check
            </Button>
          ) : null}
          {canDeleteStale ? (
            <Button
              variant="outline"
              onClick={() => onRemoveStatus("stale")}
              className="h-7 text-[10.5px]"
            >
              Delete stale
            </Button>
          ) : null}
          {resolved > 0 ? (
            <Button
              variant="outline"
              onClick={() => onRemoveStatus("resolved")}
              className="h-7 text-[10.5px]"
            >
              Clear resolved
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
