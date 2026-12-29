import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Braces, Check, Copy, Download, Eye, FileText, Send, Trash2, X } from "lucide-react";
import { reviewPacketFilename } from "../../server/protocol.js";
import { api } from "../lib/api.js";
import {
  createReviewPacket,
  formatReviewPacketJson,
  formatReviewPacketMarkdown,
  type ReviewPacketInput,
} from "../lib/reviewPacket.js";
import { cn } from "../lib/cn.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import type { ReviewSummary } from "../lib/reviewSession.js";
import { Button } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";

type CopyStatus = "idle" | "copied" | "failed";

function useReviewPacket({
  comments,
  diffArgs,
  repoRoot,
  snapshotId,
  summary,
  totalFiles,
  viewedFiles,
}: ReviewPacketInput) {
  const packet = useMemo(
    () =>
      createReviewPacket({
        comments,
        diffArgs,
        repoRoot,
        snapshotId,
        summary,
        totalFiles,
        viewedFiles,
      }),
    [comments, diffArgs, repoRoot, snapshotId, summary, totalFiles, viewedFiles],
  );
  const markdown = useMemo(() => formatReviewPacketMarkdown(packet), [packet]);
  const json = useMemo(() => formatReviewPacketJson(packet), [packet]);
  return { hasSummary: packet.summary != null, json, markdown };
}

function noteNoun(count: number): string {
  return count === 1 ? "note" : "notes";
}

/**
 * The one place a review leaves DiffDeck: copy for an agent chat, download
 * the JSON packet, or print it in the terminal that launched DiffDeck.
 */
export function HandoffBar(props: ReviewPacketInput) {
  const { hasSummary, json, markdown } = useReviewPacket(props);
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const count = props.comments.length;

  useEffect(() => {
    if (copyStatus === "idle") return;
    const timer = window.setTimeout(() => {
      setCopyStatus("idle");
      setStatusMessage("");
    }, 1600);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  if (count === 0 && !hasSummary) return null;
  const copyLabel = count === 0 ? "Copy summary" : `Copy ${count} ${noteNoun(count)}`;
  const copyName =
    count === 0 ? "Copy review summary" : copyLabel + (hasSummary ? " and summary" : "");

  const report = (status: CopyStatus, message: string) => {
    setCopyStatus(status);
    setStatusMessage(message);
  };

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(markdown);
      report("copied", "Copied review packet");
    } catch {
      report("failed", "Unable to copy review packet");
    }
  };

  const handleDownload = () => {
    // Save the exact preview, even if the review server has disconnected.
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = reviewPacketFilename(props.snapshotId);
    link.click();
    // Give the browser time to start reading the blob before releasing it.
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const handleSend = async () => {
    try {
      await api.sendReviewPacket(json);
      report("copied", "Sent review packet to the terminal");
    } catch {
      report("failed", "Unable to send the review packet to the terminal");
    }
  };

  return (
    <section
      className="app-copy-comment-actions flex items-center gap-1 text-[12px] font-medium"
      aria-label="Comment actions"
    >
      <Button
        onClick={handleCopy}
        aria-label={`${copyName} for agent`}
        title="Copy notes with code context, ready to paste into your agent"
        className="h-8 min-w-0 flex-1 justify-start gap-2 rounded-md px-2.5 text-[12px]"
      >
        <span
          aria-hidden="true"
          data-status={copyStatus}
          className="app-comment-action-badge app-copy-status inline-grid size-3.5 shrink-0 place-items-center"
        >
          <Copy
            className={cn(
              "app-copy-status-item size-3.5",
              copyStatus === "idle" && "app-copy-status-item-visible",
            )}
          />
          <Check
            className={cn(
              "app-copy-status-item size-3.5",
              copyStatus === "copied" && "app-copy-status-item-visible",
            )}
          />
          <X
            className={cn(
              "app-copy-status-item size-3.5",
              copyStatus === "failed" && "app-copy-status-item-visible",
            )}
          />
        </span>
        <span className="min-w-0 truncate">{copyLabel}</span>
        <span
          className={cn(
            "app-handoff-hint ml-auto shrink-0 text-[10.5px] font-normal",
            count === 0 && "hidden",
          )}
        >
          for agent
        </span>
      </Button>
      <Button
        aria-label="Download review packet as JSON"
        type="button"
        onClick={handleDownload}
        variant="outline"
        size="icon"
        title="Download JSON packet"
        className="size-8 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
      >
        <Download />
      </Button>
      <Button
        variant="outline"
        size="icon"
        onClick={handleSend}
        aria-label="Send review packet to terminal"
        title="Print the packet in the terminal running DiffDeck"
        className="size-8 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
      >
        <Send />
      </Button>
      <output className="sr-only" aria-live="polite">
        {statusMessage}
      </output>
    </section>
  );
}

/** Exact packet preview plus the destructive clear, kept beside the notes. */
export function PacketPreview({
  onClearAll,
  ...source
}: ReviewPacketInput & { onClearAll: () => void }) {
  const { hasSummary, json, markdown } = useReviewPacket(source);
  const [previewFormat, setPreviewFormat] = useState<"markdown" | "json">("markdown");
  const [clearConfirmation, setClearConfirmation] = useState({ active: false, commentCount: 0 });
  const count = source.comments.length;
  const isConfirmingClear = clearConfirmation.active && clearConfirmation.commentCount === count;

  useEffect(() => {
    if (!isConfirmingClear) return;
    const timer = window.setTimeout(
      () => setClearConfirmation({ active: false, commentCount: 0 }),
      3000,
    );
    return () => window.clearTimeout(timer);
  }, [isConfirmingClear]);

  if (count === 0 && !hasSummary) return null;

  const handleClearClick = () => {
    if (!isConfirmingClear) {
      setClearConfirmation({ active: true, commentCount: count });
      return;
    }
    onClearAll();
    setClearConfirmation({ active: false, commentCount: 0 });
  };

  return (
    <div className="flex flex-col gap-1.5 text-[11.5px] font-medium">
      <details className="group rounded-md border border-border bg-background">
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2.5 text-[11.5px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <Eye aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <span className="min-w-0 flex-1">Preview exact packet</span>
        </summary>
        <div className="border-t border-border p-1.5">
          <div className="mb-1.5 grid grid-cols-2 gap-1 rounded-md bg-muted p-0.5 text-[10.5px]">
            <Button
              aria-pressed={previewFormat === "markdown"}
              className="h-7 text-[10.5px]"
              onClick={() => setPreviewFormat("markdown")}
              size="xs"
              variant={previewFormat === "markdown" ? "secondary" : "ghost"}
            >
              <FileText aria-hidden="true" />
              Markdown
            </Button>
            <Button
              aria-pressed={previewFormat === "json"}
              className="h-7 text-[10.5px]"
              onClick={() => setPreviewFormat("json")}
              size="xs"
              variant={previewFormat === "json" ? "secondary" : "ghost"}
            >
              <Braces aria-hidden="true" />
              JSON
            </Button>
          </div>
          <pre
            aria-label={`Exact ${previewFormat} review packet`}
            className="max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-2 font-mono text-[9.5px] leading-4 text-foreground"
            tabIndex={0}
          >
            {previewFormat === "markdown" ? markdown : json}
          </pre>
        </div>
      </details>
      <Button
        variant={isConfirmingClear ? "destructive" : "ghost"}
        onClick={handleClearClick}
        aria-label={`${isConfirmingClear ? "Confirm clear" : "Clear"} ${count} ${noteNoun(count)}`}
        title={isConfirmingClear ? "Click again to confirm" : "Delete every note in this review"}
        className={cn(
          "h-8 w-full justify-start rounded-md px-2.5 text-[11.5px]",
          !isConfirmingClear && "text-muted-foreground hover:text-destructive",
          count === 0 && "hidden",
        )}
        size="xs"
      >
        <Trash2 aria-hidden="true" className="size-3.5" />
        {isConfirmingClear ? "Click again to delete all notes" : "Clear all notes"}
      </Button>
    </div>
  );
}

/**
 * One overall note for the review (context, or a clean "looks good"). A summary
 * from an earlier snapshot stays visible but is left out until it is kept.
 */
export function ReviewSummaryField({
  onChange,
  snapshotId,
  summary,
}: {
  onChange: (body: string) => void;
  snapshotId: string;
  summary: ReviewSummary | null;
}) {
  const id = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const body = summary?.body ?? "";
  const stale = summary != null && summary.snapshotId !== snapshotId;
  return (
    <div className="flex flex-col gap-1 text-[11.5px]">
      <div className="flex min-h-6 items-center gap-2 px-0.5">
        <label htmlFor={id} className="font-medium text-foreground">
          Review summary
        </label>
        {body.length > 0 ? (
          <Button
            aria-label="Clear review summary"
            className="ml-auto h-6 px-1.5 text-[10.5px] text-muted-foreground"
            onClick={() => {
              onChange("");
              textarea.current?.focus();
            }}
            size="xs"
            variant="ghost"
          >
            Clear
          </Button>
        ) : (
          <span className="ml-auto text-[10.5px] text-muted-foreground">Optional</span>
        )}
      </div>
      <Textarea
        aria-describedby={stale ? `${id}-stale` : undefined}
        className="min-h-14 resize-y px-2 py-1.5 text-xs"
        id={id}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.currentTarget.blur();
        }}
        placeholder="Overall verdict or context for your agent"
        ref={textarea}
        rows={2}
        value={body}
      />
      {stale ? (
        <div
          id={`${id}-stale`}
          className="flex items-center gap-2 rounded-md bg-warning-muted px-2 py-1 text-[10.5px] leading-4 text-warning-foreground"
        >
          <span className="min-w-0 flex-1">
            Written for an earlier snapshot, so it is left out of the handoff.
          </span>
          <Button
            className="h-6 shrink-0 px-1.5 text-[10.5px]"
            onClick={() => onChange(body)}
            size="xs"
            variant="outline"
          >
            Keep
          </Button>
        </div>
      ) : null}
    </div>
  );
}
