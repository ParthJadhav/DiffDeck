import type { FileDiffMetadata } from "@pierre/diffs";

export type AccessiblePatchRow =
  | {
      content: string;
      key: string;
      kind: "hunk";
      newLine: null;
      oldLine: null;
    }
  | {
      content: string;
      key: string;
      kind: "context";
      newLine: number;
      oldLine: number;
    }
  | {
      content: string;
      key: string;
      kind: "addition";
      newLine: number;
      oldLine: null;
      side: "additions";
    }
  | {
      content: string;
      key: string;
      kind: "deletion";
      newLine: null;
      oldLine: number;
      side: "deletions";
    };

export function buildAccessiblePatchRows(fileDiff: FileDiffMetadata, limit: number) {
  // Count hidden lines from segment lengths without copying their text or building keys.
  let total = 0;
  const rows: AccessiblePatchRow[] = [];
  fileDiff.hunks.forEach((hunk, hunkIndex) => {
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;
    total += 1;
    if (rows.length < limit)
      rows.push({
        content:
          hunk.hunkSpecs ??
          `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@${hunk.hunkContext == null ? "" : ` ${hunk.hunkContext}`}`,
        key: `hunk-${hunkIndex}`,
        kind: "hunk",
        newLine: null,
        oldLine: null,
      });
    hunk.hunkContent.forEach((segment, segmentIndex) => {
      total += segment.type === "context" ? segment.lines : segment.deletions + segment.additions;
      if (rows.length >= limit) return;
      if (segment.type === "context") {
        for (let offset = 0; offset < segment.lines && rows.length < limit; offset += 1) {
          rows.push({
            content: normalizePatchLine(fileDiff.additionLines[segment.additionLineIndex + offset]),
            key: `hunk-${hunkIndex}-context-${segmentIndex}-${offset}`,
            kind: "context",
            newLine,
            oldLine,
          });
          oldLine += 1;
          newLine += 1;
        }
        return;
      }
      for (let offset = 0; offset < segment.deletions && rows.length < limit; offset += 1) {
        rows.push({
          content: normalizePatchLine(fileDiff.deletionLines[segment.deletionLineIndex + offset]),
          key: `hunk-${hunkIndex}-deletion-${segmentIndex}-${offset}`,
          kind: "deletion",
          newLine: null,
          oldLine,
          side: "deletions",
        });
        oldLine += 1;
      }
      for (let offset = 0; offset < segment.additions && rows.length < limit; offset += 1) {
        rows.push({
          content: normalizePatchLine(fileDiff.additionLines[segment.additionLineIndex + offset]),
          key: `hunk-${hunkIndex}-addition-${segmentIndex}-${offset}`,
          kind: "addition",
          newLine,
          oldLine: null,
          side: "additions",
        });
        newLine += 1;
      }
    });
  });
  return { rows, total };
}

function normalizePatchLine(value: string | undefined): string {
  return (value ?? "").replace(/(?:\r\n|\r|\n)$/, "");
}
