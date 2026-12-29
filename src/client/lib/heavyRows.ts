import { cleanLastNewline, type FileDiffMetadata } from "@pierre/diffs";
import type { LineLocation } from "./appEvents.js";

export type Row =
  | { kind: "context"; text: string; oldNum: number; newNum: number }
  | { kind: "add"; text: string; newNum: number }
  | { kind: "delete"; text: string; oldNum: number }
  | { kind: "gap"; label: string };

// Pierre keeps the trailing line terminator; we render with `white-space: pre`
// inside fixed-height rows so any literal newline would push content out.
const stripNewline = (line: string | undefined) => (line == null ? "" : cleanLastNewline(line));

// Each run starts at a display row and covers consecutive source lines.
// Gaps occupy a display row but have no source line on either side.
type Run = { start: number; count: number } & (
  | { kind: "gap"; label: string }
  | { kind: "context"; index: number; oldNum: number; newNum: number }
  | { kind: "delete"; index: number; oldNum: number }
  | { kind: "add"; index: number; newNum: number }
);

export function buildHeavyRows(fileDiff: FileDiffMetadata | null) {
  const runs: Run[] = [];
  let length = 0;
  const hunks = fileDiff?.hunks ?? [];
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h];
    if (h > 0 || (hunk.collapsedBefore ?? 0) > 0) {
      const label =
        hunk.hunkSpecs ??
        `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@${
          hunk.hunkContext != null ? ` ${hunk.hunkContext}` : ""
        }`;
      runs.push({ kind: "gap", label, start: length++, count: 1 });
    }
    let oldNum = hunk.deletionStart;
    let newNum = hunk.additionStart;
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        runs.push({
          kind: "context",
          start: length,
          count: content.lines,
          index: content.additionLineIndex,
          oldNum,
          newNum,
        });
        length += content.lines;
        oldNum += content.lines;
        newNum += content.lines;
        continue;
      }
      if (content.deletions > 0) {
        runs.push({
          kind: "delete",
          start: length,
          count: content.deletions,
          index: content.deletionLineIndex,
          oldNum,
        });
        length += content.deletions;
        oldNum += content.deletions;
      }
      if (content.additions > 0) {
        runs.push({
          kind: "add",
          start: length,
          count: content.additions,
          index: content.additionLineIndex,
          newNum,
        });
        length += content.additions;
        newNum += content.additions;
      }
    }
  }

  function indexOfLine({ side, line }: LineLocation): number {
    for (const run of runs) {
      let first: number | undefined;
      if (side === "additions" && "newNum" in run) first = run.newNum;
      if (side === "deletions" && "oldNum" in run) first = run.oldNum;
      if (first != null && line >= first && line < first + run.count)
        return run.start + line - first;
    }
    return -1;
  }

  function slice(start: number, end: number): Row[] {
    if (!fileDiff || start >= end) return [];
    // Jump straight to the first run overlapping the viewport.
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const run = runs[mid];
      if (run.start + run.count <= start) low = mid + 1;
      else high = mid;
    }
    const rows: Row[] = [];
    for (let i = low; i < runs.length; i++) {
      const run = runs[i];
      if (run.start >= end) break;
      if (run.kind === "gap") {
        rows.push({ kind: "gap", label: run.label });
        continue;
      }
      const source = run.kind === "delete" ? fileDiff.deletionLines : fileDiff.additionLines;
      const stop = Math.min(run.count, end - run.start);
      for (let offset = Math.max(0, start - run.start); offset < stop; offset++) {
        const text = stripNewline(source[run.index + offset]);
        if (run.kind === "delete") rows.push({ kind: "delete", text, oldNum: run.oldNum + offset });
        else if (run.kind === "add") rows.push({ kind: "add", text, newNum: run.newNum + offset });
        else
          rows.push({
            kind: "context",
            text,
            oldNum: run.oldNum + offset,
            newNum: run.newNum + offset,
          });
      }
    }
    return rows;
  }

  return { length, indexOfLine, slice };
}
