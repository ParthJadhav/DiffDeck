import { describe, expect, test } from "bun:test";
import type { FileDiffMetadata } from "@pierre/diffs";
import { formatCommentExport } from "../src/client/lib/commentExport.js";
import {
  createReviewSession,
  createReviewSessionIdentity,
  deleteReviewComment,
  parseReviewSession,
  reconcileAnnotationsToComments,
  reviewAnnotations,
  editInlineDrafts,
  reconcileCommentAnchors,
  reconcileReviewSession,
  removeReviewComments,
  saveReviewComment,
  serializeReviewSession,
  updateReviewComment,
  type ReviewAnnotation,
  type ReviewSessionSnapshot,
} from "../src/client/lib/reviewSession.js";

const first: ReviewSessionSnapshot = {
  diffArgs: ["--cached"],
  files: [
    { path: "src/a.ts", diffId: "a1" },
    { path: "src/b.ts", diffId: "b1" },
  ],
  repoRoot: "/repo",
  snapshotId: "snapshot-1",
};
const LARGE_FILE_COUNT = 23_000;

describe("ReviewSession", () => {
  test("uses repository and diff arguments as the durable identity", () => {
    expect(createReviewSessionIdentity(first)).toBe(
      createReviewSessionIdentity({ ...first, snapshotId: "later", files: [] }),
    );
  });

  test("round trips persisted review progress, drafts, and filters", () => {
    const state = createReviewSession(first, ["src/b.ts"]);
    state.viewedPaths = ["src/a.ts"];
    state.filters.path = "src";
    state.fileCommentDrafts["src/a.ts"] = { body: "file-level draft", intent: "blocking" };
    state.fileOrder = "size";
    state.fileViewMode = "list";
    state.reviewMode = "focus";
    state.reviewSurface = "accessible";
    state.inlineDrafts["src/a.ts"] = [
      {
        side: "additions",
        lineNumber: 2,
        metadata: { id: "draft", body: "half typed", kind: "comment-form" },
      },
    ];
    expect(parseReviewSession(serializeReviewSession(state), first)).toEqual(state);
  });

  test("reconciles 23,000 persisted viewed and collapsed paths in deterministic order", () => {
    const files = Array.from({ length: LARGE_FILE_COUNT }, (_, index) => {
      const padded = String(index).padStart(5, "0");
      return {
        diffId: `diff-${padded}`,
        path: `src/group-${padded.slice(0, 2)}/file-${padded}.ts`,
      };
    });
    const snapshot: ReviewSessionSnapshot = {
      diffArgs: ["--cached"],
      files,
      repoRoot: "/large-repo",
      snapshotId: "large-before",
    };
    const paths = files.map((item) => item.path);
    const changedPath = paths[Math.floor(LARGE_FILE_COUNT / 2)]!;
    const state = createReviewSession(snapshot);
    state.collapsedPaths = reverseCopy(paths.filter((path) => path !== changedPath));
    state.collapsedPaths.push(paths[0]!, "removed.ts");
    state.viewedPaths = reverseCopy(paths);
    state.viewedPaths.push(paths[0]!, "removed.ts");

    const reconciled = parseReviewSession(
      serializeReviewSession(state),
      {
        ...snapshot,
        files: files.map((item) =>
          item.path === changedPath ? { ...item, diffId: `${item.diffId}-changed` } : item,
        ),
        snapshotId: "large-after",
      },
      [changedPath],
    );

    expect(reconciled.collapsedPaths).toEqual(paths);
    expect(reconciled.viewedPaths).toEqual(paths.filter((path) => path !== changedPath));
  });

  test("migrates version 1 through 4 persistence without losing review progress", () => {
    const state = createReviewSession(first);
    state.viewedPaths = ["src/a.ts"];
    const legacy = JSON.stringify({ ...state, reviewMode: undefined, version: 1 });
    expect(parseReviewSession(legacy, first)).toMatchObject({
      fileCommentDrafts: {},
      fileOrder: "path",
      fileViewMode: "tree",
      reviewMode: "all",
      reviewSurface: "rich",
      version: 5,
      viewedPaths: ["src/a.ts"],
    });
    expect(parseReviewSession(JSON.stringify({ ...state, version: 2 }), first).version).toBe(5);
    expect(parseReviewSession(JSON.stringify({ ...state, version: 3 }), first)).toMatchObject({
      fileOrder: "path",
      fileViewMode: "tree",
      version: 5,
    });
    expect(parseReviewSession(JSON.stringify({ ...state, version: 4 }), first)).toMatchObject({
      reviewSurface: "rich",
      version: 5,
    });
  });

  test("keeps the review summary stamped with the snapshot it was written for", () => {
    const state = createReviewSession(first);
    state.reviewSummary = { body: "Looks good", snapshotId: "snapshot-1" };
    const raw = serializeReviewSession(state);
    expect(parseReviewSession(raw, first).reviewSummary).toEqual(state.reviewSummary);
    expect(parseReviewSession(raw, { ...first, snapshotId: "snapshot-2" }).reviewSummary).toEqual(
      state.reviewSummary,
    );
    for (const reviewSummary of [undefined, { body: 3 }, { body: "", snapshotId: "x" }]) {
      expect(
        parseReviewSession(JSON.stringify({ ...state, reviewSummary }), first).reviewSummary,
      ).toBeNull();
    }
  });

  test("falls back safely for corrupt and old persistence", () => {
    expect(parseReviewSession(null, first)).toEqual(createReviewSession(first));
    expect(parseReviewSession("not json", first)).toEqual(createReviewSession(first));
    expect(parseReviewSession(JSON.stringify({ version: 0 }), first)).toEqual(
      createReviewSession(first),
    );
  });

  test("sanitizes malformed persisted collections and normalizes current paths", () => {
    const state = createReviewSession(first);
    const malformed = JSON.stringify({
      ...state,
      annotationsByFile: {
        "src/a.ts": [
          null,
          { side: "elsewhere", lineNumber: 1, metadata: {} },
          {
            side: "deletions",
            lineNumber: 3,
            metadata: { id: "valid", body: "Keep", kind: "comment" },
          },
        ],
        "src/b.ts": "not-an-array",
      },
      collapsedPaths: ["src/a.ts", 4, "removed.ts"],
      commentExports: [null, { id: "invalid" }, comment("src/a.ts")],
      fileCommentDrafts: { "src/a.ts": "draft", "src/b.ts": 3 },
      fileIdentities: [],
      filters: {
        binary: true,
        extensions: ["ts", 2, "ts"],
        path: 9,
        statuses: "modified",
      },
      selectedPath: "removed.ts",
      viewedPaths: ["src/a.ts", "removed.ts"],
    });
    expect(parseReviewSession(malformed, first)).toMatchObject({
      inlineDrafts: {
        "src/a.ts": [
          { lineNumber: 3, side: "deletions", metadata: { kind: "comment-form", body: "Keep" } },
        ],
      },
      collapsedPaths: ["src/a.ts"],
      commentExports: [comment("src/a.ts")],
      fileCommentDrafts: { "src/a.ts": { body: "draft" } },
      fileIdentities: {},
      filters: { binary: true, extensions: ["ts"], path: "", statuses: [] },
      selectedPath: "src/a.ts",
      viewedPaths: ["src/a.ts"],
    });
  });

  test("saving, editing and deleting a note keeps the diff annotation and packet record in step", () => {
    const state = createReviewSession(first);
    state.inlineDrafts["src/a.ts"] = [
      {
        side: "additions",
        lineNumber: 1,
        metadata: { id: "src/a.ts", body: "draft", kind: "comment-form" },
      },
    ];
    const saved = saveReviewComment(state, { ...comment("src/a.ts"), scope: "line" });
    expect(saved.commentExports).toHaveLength(1);
    expect(reviewAnnotations(saved)["src/a.ts"]).toEqual([
      expect.objectContaining({
        lineNumber: 1,
        metadata: expect.objectContaining({ body: "Review this", kind: "comment" }),
      }),
    ]);

    const fromAccessibleView = saveReviewComment(saved, {
      ...comment("src/b.ts"),
      scope: "line",
    });
    expect(reviewAnnotations(fromAccessibleView)["src/b.ts"]?.[0]?.metadata.body).toBe(
      "Review this",
    );

    const fileNote = saveReviewComment(saved, { ...comment("src/b.ts"), scope: "file" });
    expect(reviewAnnotations(fileNote)["src/b.ts"]).toBeUndefined();
    expect(fileNote.commentExports).toHaveLength(2);

    const edited = updateReviewComment(saved, { ...saved.commentExports[0]!, body: "Edited" });
    expect(edited.commentExports[0]?.body).toBe("Edited");
    expect(reviewAnnotations(edited)["src/a.ts"]?.[0]?.metadata.body).toBe("Edited");

    const deleted = deleteReviewComment(edited, "src/a.ts");
    expect(deleted.commentExports).toEqual([]);
    expect(reviewAnnotations(deleted)).toEqual({});
  });

  test("clearing notes drops their edits but keeps independent drafts through reload", () => {
    const draft: ReviewAnnotation = {
      side: "additions",
      lineNumber: 2,
      metadata: { id: "new", body: "Still writing", kind: "comment-form", intent: "nit" },
    };
    const editing = (id: string): ReviewAnnotation => ({
      side: "additions",
      lineNumber: 1,
      metadata: { id, body: "Editing", kind: "comment-form", editing: true },
    });
    const state = createReviewSession(first);
    state.viewedPaths = ["src/a.ts"];
    state.fileCommentDrafts = { "src/b.ts": { body: "File draft" } };
    state.commentExports = [comment("src/a.ts"), comment("src/b.ts")];
    state.inlineDrafts = {
      "src/a.ts": [editing("src/a.ts"), draft],
      "src/b.ts": [editing("src/b.ts")],
    };

    const oneRemoved = removeReviewComments(state, new Set(["src/a.ts"]));
    expect(oneRemoved.commentExports).toEqual([comment("src/b.ts")]);
    expect(oneRemoved.inlineDrafts).toEqual({
      "src/a.ts": [draft],
      "src/b.ts": [editing("src/b.ts")],
    });

    const cleared = removeReviewComments(state, new Set(["src/a.ts", "src/b.ts"]));
    expect(cleared.commentExports).toEqual([]);
    expect(cleared.inlineDrafts).toEqual({ "src/a.ts": [draft] });
    expect(cleared.fileCommentDrafts).toEqual({ "src/b.ts": { body: "File draft" } });
    expect(cleared.viewedPaths).toEqual(["src/a.ts"]);
    expect(parseReviewSession(serializeReviewSession(cleared), first)).toEqual(cleared);
  });

  test("keeps a note's label through save, edit and reload; legacy notes stay unlabelled", () => {
    const state = createReviewSession(first);
    state.inlineDrafts["src/a.ts"] = [
      {
        side: "additions",
        lineNumber: 1,
        metadata: { id: "src/a.ts", body: "draft", kind: "comment-form" },
      },
    ];
    const saved = saveReviewComment(state, {
      ...comment("src/a.ts"),
      intent: "blocking",
      scope: "line",
    });
    const metadata = reviewAnnotations(saved)["src/a.ts"]?.[0]?.metadata;
    expect(metadata).toMatchObject({ intent: "blocking", kind: "comment" });
    expect(metadata?.editing).toBeUndefined();

    const relabelled = updateReviewComment(saved, { ...saved.commentExports[0]!, intent: "nit" });
    expect(reviewAnnotations(relabelled)["src/a.ts"]?.[0]?.metadata.intent).toBe("nit");
    const reloaded = parseReviewSession(serializeReviewSession(relabelled), first);
    expect(reloaded.commentExports[0]?.intent).toBe("nit");
    expect(reviewAnnotations(reloaded)["src/a.ts"]?.[0]?.metadata.intent).toBe("nit");

    const unlabelled = updateReviewComment(saved, {
      ...saved.commentExports[0]!,
      intent: undefined,
    });
    expect(reviewAnnotations(unlabelled)["src/a.ts"]?.[0]?.metadata.intent).toBeUndefined();

    const legacy = JSON.stringify({
      ...state,
      annotationsByFile: {
        "src/a.ts": [
          {
            side: "additions",
            lineNumber: 1,
            metadata: { id: "src/a.ts", body: "old", intent: "urgent", kind: "comment" },
          },
        ],
      },
      commentExports: [comment("src/a.ts"), { ...comment("src/b.ts"), intent: "urgent" }],
      version: 4,
    });
    const parsed = parseReviewSession(legacy, first);
    expect(parsed.commentExports.map((item) => "intent" in item)).toEqual([false, false]);
    expect(parsed.inlineDrafts).toEqual({});
    expect(reviewAnnotations(parsed)["src/a.ts"]?.[0]?.metadata.body).toBe("Review this");
    expect(reviewAnnotations(parsed)["src/a.ts"]?.[0]?.metadata.intent).toBeUndefined();
  });

  test("a draft survives a Notes edit and reload, then Cancel reveals the latest saved value", () => {
    const original = { ...comment("src/a.ts"), scope: "line" as const, intent: "nit" as const };
    const state = saveReviewComment(createReviewSession(first), original);
    const draft = editInlineDrafts(state, original.filePath, (rows) =>
      rows.map((row) => ({
        ...row,
        metadata: { ...row.metadata, kind: "comment-form", body: "typing" },
      })),
    );
    const saved = updateReviewComment(draft, { ...original, body: "latest", intent: "blocking" });
    const serialized = serializeReviewSession(saved);
    expect(serialized.split('"latest"')).toHaveLength(2);
    const restored = parseReviewSession(serialized, first);
    expect(reviewAnnotations(restored)[original.filePath]?.[0]?.metadata).toMatchObject({
      body: "typing",
      intent: "nit",
      editing: true,
    });
    expect(restored.commentExports[0]).toMatchObject({ body: "latest", intent: "blocking" });
    const cancelled = editInlineDrafts(restored, original.filePath, () => []);
    expect(reviewAnnotations(cancelled)[original.filePath]?.[0]?.metadata).toMatchObject({
      body: "latest",
      intent: "blocking",
      kind: "comment",
    });
    expect(reviewAnnotations(deleteReviewComment(restored, original.id))).toEqual({});
  });

  test("retains unchanged progress and invalidates only changed files", () => {
    const state = createReviewSession(first);
    state.viewedPaths = ["src/a.ts", "src/b.ts"];
    state.commentExports = [comment("src/a.ts"), comment("src/b.ts")];
    const next = reconcileReviewSession(state, {
      ...first,
      snapshotId: "snapshot-2",
      files: [
        { path: "src/a.ts", diffId: "a2" },
        { path: "src/b.ts", diffId: "b1" },
      ],
    });
    expect(next.viewedPaths).toEqual(["src/b.ts"]);
    expect(next.commentExports.map((item) => item.status)).toEqual(["stale", undefined]);
  });

  test("falls back to the first file after a selected file is deleted or renamed", () => {
    const state = createReviewSession(first);
    state.selectedPath = "src/a.ts";
    const next = reconcileReviewSession(state, {
      ...first,
      snapshotId: "snapshot-2",
      files: [{ path: "src/b.ts", diffId: "b1" }],
    });
    expect(next.selectedPath).toBe("src/b.ts");
  });

  test("moves selected state, annotations, and anchors across a detected rename", () => {
    const state = createReviewSession(first);
    state.selectedPath = "src/a.ts";
    state.inlineDrafts["src/a.ts"] = [
      {
        side: "additions",
        lineNumber: 1,
        metadata: { body: "rename", id: "rename", kind: "comment-form" },
      },
    ];
    state.commentExports = [comment("src/a.ts")];
    state.fileCommentDrafts["src/a.ts"] = { body: "Remember the module boundary", intent: "nit" };
    const next = reconcileReviewSession(state, {
      ...first,
      snapshotId: "snapshot-rename",
      files: [{ path: "src/renamed.ts", prevPath: "src/a.ts", diffId: "renamed" }],
    });
    expect(next.selectedPath).toBe("src/renamed.ts");
    expect(next.inlineDrafts["src/renamed.ts"]).toHaveLength(1);
    expect(next.commentExports[0]).toMatchObject({
      filePath: "src/renamed.ts",
      status: "stale",
    });
    expect(next.fileCommentDrafts).toEqual({
      "src/renamed.ts": { body: "Remember the module boundary", intent: "nit" },
    });
  });

  test("keeps file-level notes open across content refresh and reopens stale file notes", () => {
    const state = createReviewSession(first);
    state.commentExports = [
      {
        ...comment("src/a.ts"),
        contextLines: [],
        lineNumber: 0,
        scope: "file",
        status: "open",
      },
    ];
    const refreshed = reconcileReviewSession(state, {
      ...first,
      snapshotId: "snapshot-2",
      files: [
        { path: "src/a.ts", diffId: "a2" },
        { path: "src/b.ts", diffId: "b1" },
      ],
    });
    expect(refreshed.commentExports[0]).toMatchObject({ scope: "file", status: "open" });
    const stale = { ...refreshed.commentExports[0]!, status: "stale" as const };
    expect(
      reconcileCommentAnchors(
        [stale],
        { "src/a.ts": fullDiff("src/a.ts", ["next\n"]) },
        "snapshot-3",
      )[0],
    ).toMatchObject({ scope: "file", status: "open", snapshotId: "snapshot-3" });
  });

  test("re-anchors unique shifted content, resolves removed content, and keeps ambiguity stale", () => {
    const shifted = { ...comment("src/a.ts"), status: "stale" as const };
    const resolved = { ...comment("src/b.ts", "gone"), id: "resolved", status: "stale" as const };
    const ambiguous = {
      ...comment("src/c.ts", "repeat"),
      id: "ambiguous",
      status: "stale" as const,
    };
    const result = reconcileCommentAnchors(
      [shifted, resolved, ambiguous],
      {
        "src/a.ts": fullDiff("src/a.ts", ["zero\n", "target\n"]),
        "src/b.ts": fullDiff("src/b.ts", ["replacement\n"]),
        "src/c.ts": fullDiff("src/c.ts", ["repeat\n", "repeat\n"]),
      },
      "snapshot-2",
    );
    expect(result[0]).toMatchObject({ lineNumber: 2, status: "open", snapshotId: "snapshot-2" });
    expect(result[1]?.status).toBe("resolved");
    expect(result[1]?.contextLines).toEqual(resolved.contextLines);
    expect(result[2]?.status).toBe("stale");
    expect(result[2]?.contextLines).toEqual(ambiguous.contextLines);
    const annotations = reconcileAnnotationsToComments(
      {
        "src/a.ts": [
          {
            side: "additions",
            lineNumber: 1,
            metadata: { body: "Review this", id: "src/a.ts", kind: "comment" },
          },
        ],
      },
      result,
    );
    expect(annotations["src/a.ts"]?.[0]?.lineNumber).toBe(2);
    expect(reconcileAnnotationsToComments(annotations, result)).toBe(annotations);
  });

  test("rebuilds a re-anchored note's context so the handoff heading and excerpt agree", () => {
    const note = {
      ...comment("src/a.ts"),
      contextLines: [
        { content: "before", lineNumber: 1, target: false },
        { content: "target", lineNumber: 2, target: true },
        { content: "after", lineNumber: 3, target: false },
      ],
      intent: "blocking" as const,
      lineNumber: 2,
      scope: "line" as const,
      status: "stale" as const,
    };
    const shifted = reconcileCommentAnchors(
      [note],
      {
        "src/a.ts": fullDiff("src/a.ts", ["one\n", "two\n", "before\n", "target\n", "after\n"]),
      },
      "snapshot-2",
    );
    expect(shifted).toEqual([
      {
        ...note,
        contextLines: [
          { content: "two", lineNumber: 2, target: false },
          { content: "before", lineNumber: 3, target: false },
          { content: "target", lineNumber: 4, target: true },
          { content: "after", lineNumber: 5, target: false },
        ],
        lineNumber: 4,
        snapshotId: "snapshot-2",
        status: "open",
      },
    ]);
    const markdown = formatCommentExport(shifted);
    expect(markdown).toContain("1. src/a.ts:4 (new file)");
    expect(markdown).toContain("\n> 4 | target\n");

    const sameLine = reconcileCommentAnchors(
      [note],
      { "src/a.ts": fullDiff("src/a.ts", ["new before\n", "target\n", "new after\n"]) },
      "snapshot-2",
    );
    expect(sameLine[0]).toMatchObject({
      contextLines: [
        { content: "new before", lineNumber: 1, target: false },
        { content: "target", lineNumber: 2, target: true },
        { content: "new after", lineNumber: 3, target: false },
      ],
      lineNumber: 2,
      status: "open",
    });
  });

  test("re-anchors comments inside partial hunks on either side", () => {
    const partial = {
      name: "src/a.ts",
      type: "change",
      isPartial: true,
      additionLines: ["context\n", "new target\n"],
      deletionLines: ["context\n", "old target\n"],
      hunks: [
        {
          additionStart: 20,
          additionCount: 2,
          additionLineIndex: 0,
          deletionStart: 10,
          deletionCount: 2,
          deletionLineIndex: 0,
        },
      ],
    } as FileDiffMetadata;
    const additions = { ...comment("src/a.ts", "new target"), status: "stale" as const };
    const deletions = {
      ...comment("src/a.ts", "old target"),
      id: "old",
      side: "deletions" as const,
      status: "stale" as const,
    };
    expect(
      reconcileCommentAnchors([additions, deletions], { "src/a.ts": partial }, "next"),
    ).toEqual([
      {
        ...additions,
        contextLines: [
          { content: "context", lineNumber: 20, target: false },
          { content: "new target", lineNumber: 21, target: true },
        ],
        lineNumber: 21,
        snapshotId: "next",
        status: "open",
      },
      {
        ...deletions,
        contextLines: [
          { content: "context", lineNumber: 10, target: false },
          { content: "old target", lineNumber: 11, target: true },
        ],
        lineNumber: 11,
        snapshotId: "next",
        status: "open",
      },
    ]);
  });
});

function comment(filePath: string, content = "target") {
  return {
    body: "Review this",
    contextLines: [{ content, lineNumber: 1, target: true }],
    filePath,
    id: filePath,
    lineNumber: 1,
    side: "additions" as const,
  };
}

function reverseCopy<T>(values: readonly T[]): T[] {
  const result: T[] = [];
  for (let index = values.length - 1; index >= 0; index -= 1) result.push(values[index]!);
  return result;
}

function fullDiff(name: string, additionLines: string[]): FileDiffMetadata {
  return {
    name,
    type: "change",
    hunks: [],
    additionLines,
    deletionLines: [],
    isPartial: false,
  } as FileDiffMetadata;
}
