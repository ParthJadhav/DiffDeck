import { expect, test } from "bun:test";
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import type { CommentExportRecord } from "../src/client/lib/commentExport.js";
import { getNoteChecks } from "../src/client/lib/noteChecks.js";
import { reconcileCommentAnchors } from "../src/client/lib/reviewSession.js";
import type { DiffFileSummary } from "../src/server/protocol.js";

const file = (path: string, extra: Partial<DiffFileSummary> = {}): DiffFileSummary => ({
  additions: 1,
  changeType: "change",
  deletions: 1,
  diffId: path,
  gitStatus: "modified",
  path,
  ...extra,
});

const files = new Map(
  [
    file("a.ts"),
    file("b.ts"),
    file("image.png", { isBinary: true }),
    file("conflict.ts", { hasMergeConflicts: true }),
  ].map((entry) => [entry.path, entry]),
);

const note = (
  id: string,
  filePath: string,
  extra: Partial<CommentExportRecord> = {},
): CommentExportRecord => ({
  body: id,
  contextLines: [{ content: "target", lineNumber: 1, target: true }],
  filePath,
  id,
  lineNumber: 1,
  side: "additions",
  status: "stale",
  ...extra,
});

function diff(path: string, ...added: string[]): FileDiffMetadata {
  const patch = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1 +1,${added.length} @@`,
    "-before",
    ...added.map((line) => `+${line}`),
    "",
  ].join("\n");
  return parsePatchFiles(patch)[0]!.files[0]!;
}

test("stale line notes wait for their file's diff, once per file", () => {
  const checks = getNoteChecks(
    [
      note("one", "a.ts"),
      note("two", "a.ts"),
      note("other", "b.ts"),
      note("open", "b.ts", { status: "open" }),
      note("resolved", "b.ts", { status: "resolved" }),
    ],
    files,
    {},
    {},
  );
  expect([...checks.notes]).toEqual([
    ["one", "checking"],
    ["two", "checking"],
    ["other", "checking"],
  ]);
  expect(checks.checkingPaths).toEqual(["a.ts", "b.ts"]);
  expect(checks.failedPaths).toEqual([]);
});

test("a diff that did not load is reported and never requested again by itself", () => {
  const notes = [note("one", "a.ts"), note("two", "b.ts")];
  const failed = getNoteChecks(notes, files, {}, { "a.ts": "Git is busy." });
  expect([...failed.notes]).toEqual([
    ["one", "failed"],
    ["two", "checking"],
  ]);
  expect(failed.failedPaths).toEqual(["a.ts"]);
  expect(failed.checkingPaths).toEqual(["b.ts"]);
  // A retry clears the error first.
  expect(getNoteChecks(notes, files, {}, {}).checkingPaths).toEqual(["a.ts", "b.ts"]);
});

test("notes that no diff can answer for stay stale without a request", () => {
  const checks = getNoteChecks(
    [
      note("missing", "gone.ts"),
      note("binary", "image.png"),
      note("conflicted", "conflict.ts"),
      note("file", "a.ts", { scope: "file" }),
    ],
    files,
    {},
    {},
  );
  expect(checks).toEqual({ checkingPaths: [], failedPaths: [], notes: new Map() });
});

test("a loaded diff settles the note without another request", () => {
  const ambiguous = [note("one", "a.ts")];
  const doubled = { "a.ts": diff("a.ts", "target", "target") };
  expect(getNoteChecks(ambiguous, files, doubled, {}).notes.size).toBe(0);

  // Until the review applies the diff, the note is still being checked, not stale.
  const moved = { "a.ts": diff("a.ts", "new line", "target") };
  const pending = getNoteChecks(ambiguous, files, moved, {});
  expect([...pending.notes]).toEqual([["one", "checking"]]);
  expect(pending.checkingPaths).toEqual([]);
  const applied = reconcileCommentAnchors(ambiguous, moved, "next");
  expect(applied).toMatchObject([{ lineNumber: 2, status: "open" }]);
  expect(getNoteChecks(applied, files, moved, {}).notes.size).toBe(0);
});
