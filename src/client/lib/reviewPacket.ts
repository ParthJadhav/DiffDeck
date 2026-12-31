import { formatCommentExport, parseNoteIntent, type CommentExportRecord } from "./commentExport.js";
import type { UncheckedNotes } from "./noteChecks.js";

export const REVIEW_PACKET_VERSION = 2;

export interface ReviewPacketInput {
  comments: readonly CommentExportRecord[];
  diffArgs: readonly string[];
  repoRoot: string;
  snapshotId: string;
  /** Overall reviewer note; blank means none. */
  summary?: string;
  totalFiles: number;
  /** Notes whose line has not been looked up in this snapshot's diff. */
  unchecked?: UncheckedNotes;
  viewedFiles: number;
}

export interface ReviewPacket {
  version: typeof REVIEW_PACKET_VERSION;
  repository: { root: string; diffArgs: string[]; snapshotId: string };
  progress: { totalFiles: number; viewedFiles: number };
  /** Present only when the reviewer wrote one, so older v2 readers are unaffected. */
  summary?: string;
  comments: Array<
    CommentExportRecord & {
      contextLines: Array<CommentExportRecord["contextLines"][number]>;
      status: "open" | "resolved" | "stale";
      /** Present only when true, so older v2 readers see an open note. */
      unchecked?: true;
    }
  >;
}

export function createReviewPacket(input: ReviewPacketInput): ReviewPacket {
  const summary = input.summary?.trim() ?? "";
  return {
    version: REVIEW_PACKET_VERSION,
    repository: {
      root: input.repoRoot,
      diffArgs: [...input.diffArgs],
      snapshotId: input.snapshotId,
    },
    progress: { totalFiles: input.totalFiles, viewedFiles: input.viewedFiles },
    ...(summary.length > 0 ? { summary } : {}),
    comments: input.comments.map(({ intent: rawIntent, ...comment }) => {
      const intent = parseNoteIntent(rawIntent);
      const unchecked = input.unchecked?.has(comment.id) === true;
      return {
        ...comment,
        // Only labelled notes carry `intent`, so unlabelled packets are unchanged.
        ...(intent ? { intent } : {}),
        body: comment.body.trim(),
        contextLines: comment.contextLines.map((line) => ({
          ...line,
          content: normalizeLine(line.content),
        })),
        status: unchecked ? "open" : (comment.status ?? "open"),
        ...(unchecked ? { unchecked } : {}),
        scope: comment.scope ?? "line",
      };
    }),
  };
}

export function formatReviewPacketMarkdown(packet: ReviewPacket): string {
  const header = [
    "# DiffDeck review packet",
    "",
    `- Snapshot: \`${packet.repository.snapshotId}\``,
    `- Diff arguments: ${packet.repository.diffArgs.length > 0 ? packet.repository.diffArgs.map((arg) => `\`${arg}\``).join(" ") : "working tree"}`,
    `- Progress: ${packet.progress.viewedFiles}/${packet.progress.totalFiles} files viewed`,
  ].join("\n");
  const summary = packet.summary ? `\n\n## Review summary\n\n${packet.summary}` : "";
  if (summary && packet.comments.length === 0) return header + summary;
  const comments = formatCommentExport(packet.comments);
  return `${header}${summary}\n\n${comments.length === 0 ? "No review comments." : comments}`;
}

export function formatReviewPacketJson(packet: ReviewPacket): string {
  return `${JSON.stringify(packet, null, 2)}\n`;
}

function normalizeLine(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\n$/, "");
}
