import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as React from "react";
import type { CommentExportRecord } from "../src/client/lib/commentExport.js";
import { emptyReviewFilters } from "../src/client/lib/fileFilters.js";
import type { ReviewSessionSnapshot } from "../src/client/lib/reviewSession.js";
import {
  useReviewSession,
  type UseReviewSessionResult,
} from "../src/client/hooks/useReviewSession.js";

interface Slot {
  value?: unknown;
  deps?: readonly unknown[];
  isState?: boolean;
}

const snapshot = (edited: string): ReviewSessionSnapshot => ({
  diffArgs: ["HEAD"],
  files: [
    { path: "edited.txt", diffId: edited },
    { path: "reviewed.txt", diffId: "reviewed" },
  ],
  repoRoot: "/repo",
  snapshotId: `snapshot-${edited}`,
});

const note = (
  id: string,
  body: string,
  snapshotId: string,
  filePath = "reviewed.txt",
): CommentExportRecord => ({
  id,
  body,
  snapshotId,
  filePath,
  status: "open",
  scope: "line",
  side: "additions",
  lineNumber: 1,
  changeType: "modified",
  contextLines: [],
});

const noDiffs = {};
const noPaths: string[] = [];
let writesFail = false;
let readsFail = false;
let cleanup: Array<() => void> = [];
let slots: Slot[] = [];
let cursor = 0;
let effects: Array<() => void> = [];

function changed(slot: Slot, deps?: readonly unknown[]): boolean {
  const previous = slot.deps;
  slot.deps = deps;
  return !previous || !deps || deps.some((dep, index) => !Object.is(dep, previous[index]));
}

/** One browser tab running the real hook. Tabs share storage, never memory. */
class Tab {
  private readonly slots: Slot[] = [];
  review!: UseReviewSessionResult;

  constructor(private shown: ReviewSessionSnapshot) {
    this.render();
  }

  show(next: ReviewSessionSnapshot) {
    this.shown = next;
    this.render();
  }

  act(action: (review: UseReviewSessionResult) => void) {
    action(this.review);
    this.render();
  }

  private render() {
    let rendered: unknown[];
    do {
      slots = this.slots;
      cursor = 0;
      effects = [];
      this.review = useReviewSession(this.shown, noPaths, noDiffs);
      rendered = this.state();
      for (const effect of effects) effect();
    } while (this.state().some((value, index) => !Object.is(value, rendered[index])));
  }

  /** Every `useState` value, so a change to any of them renders again. */
  private state() {
    return this.slots.filter((slot) => slot.isState).map(({ value }) => value);
  }
}

beforeEach(() => {
  const slot = () => (slots[cursor++] ??= {});
  const memo = (create: () => unknown, deps?: readonly unknown[]) => {
    const current = slot();
    if (changed(current, deps)) current.value = create();
    return current.value;
  };
  const mocks = [
    spyOn(React, "useMemo").mockImplementation(memo as never),
    spyOn(React, "useCallback").mockImplementation(((callback: () => unknown, deps: unknown[]) =>
      memo(() => callback, deps)) as never),
    spyOn(React, "useRef").mockImplementation(((initial: unknown) =>
      memo(() => ({ current: initial }), [])) as never),
    spyOn(React, "useEffect").mockImplementation(((effect: () => void, deps: unknown[]) => {
      if (changed(slot(), deps)) effects.push(effect);
    }) as never),
    spyOn(React, "useState").mockImplementation(((initial: () => unknown) => {
      const current = slot();
      if (changed(current, [])) current.value = initial();
      current.isState = true;
      const update = (next: unknown) => {
        current.value = typeof next === "function" ? next(current.value) : next;
      };
      return [current.value, update];
    }) as never),
  ];
  const stored = new Map<string, string>();
  writesFail = false;
  readsFail = false;
  const originalWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key: string) => {
        if (readsFail) throw new Error("Storage is disabled");
        return stored.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (writesFail) throw new Error("Quota exceeded");
        stored.set(key, value);
      },
    },
  } as never;
  cleanup = mocks.map((mock) => () => mock.mockRestore());
  cleanup.push(() => {
    globalThis.window = originalWindow;
  });
});

afterEach(() => {
  for (const undo of cleanup) undo();
});

const first = snapshot("first");
const second = snapshot("second");
const bodies = (tab: Tab) => tab.review.state.commentExports.map(({ body }) => body);

test("refreshing keeps a note after another tab marks a file viewed", () => {
  const a = new Tab(first);
  const b = new Tab(first);
  a.act((review) => review.saveComment(note("n", "Keep this note", first.snapshotId)));
  b.act((review) => review.setViewed("reviewed.txt", true));

  a.show(second);
  expect(bodies(a)).toEqual(["Keep this note"]);
  const reloaded = new Tab(second);
  expect(bodies(reloaded)).toEqual(["Keep this note"]);
  expect(reloaded.review.state.viewedPaths).toEqual(["reviewed.txt"]);
});

test("a tab refreshing last keeps another tab's edits, deletions, drafts and progress", () => {
  const start = new Tab(first);
  for (const id of ["edited", "deleted"]) {
    start.act((review) => review.saveComment(note(id, id, first.snapshotId, "edited.txt")));
  }
  const author = new Tab(first);
  const watcher = new Tab(first);
  author.act((review) =>
    review.updateComment(note("edited", "Better wording", first.snapshotId, "edited.txt")),
  );
  author.act((review) => review.deleteComment("deleted"));
  author.act((review) => review.setFileCommentDraft("reviewed.txt", { body: "Half typed" }));
  author.act((review) => review.setReviewSummary("Overall"));
  author.show(second);
  author.act((review) => review.setViewed("edited.txt", true));

  watcher.show(second);
  watcher.act((review) => review.setSelectedPath("reviewed.txt"));

  const { state } = new Tab(second).review;
  expect(state.commentExports.map(({ body }) => body)).toEqual(["Better wording"]);
  expect(state.fileCommentDrafts["reviewed.txt"]?.body).toBe("Half typed");
  expect(state.reviewSummary?.body).toBe("Overall");
  expect(state.viewedPaths).toEqual(["edited.txt"]);
});

test("an edit made as a new snapshot arrives does not undo another tab's work", () => {
  new Tab(first).act((review) =>
    review.saveComment(note("deleted", "deleted", first.snapshotId, "edited.txt")),
  );
  const author = new Tab(first);
  const watcher = new Tab(first);
  author.act((review) => review.deleteComment("deleted"));
  author.show(second);

  watcher.review.saveComment(note("n", "Keep this note", first.snapshotId));
  watcher.show(second);
  expect(bodies(new Tab(second))).toEqual(["Keep this note"]);
});

test("tabs on different snapshots keep both sets of notes", () => {
  const refreshed = new Tab(first);
  const behind = new Tab(first);
  refreshed.show(second);
  refreshed.act((review) => review.saveComment(note("new", "On second", second.snapshotId)));
  refreshed.act((review) => review.setViewed("edited.txt", true));
  behind.act((review) => review.saveComment(note("old", "On first", first.snapshotId)));
  refreshed.act((review) => review.setSelectedPath("reviewed.txt"));

  const reloaded = new Tab(second);
  expect(bodies(reloaded)).toHaveLength(2);
  expect(bodies(reloaded)).toEqual(expect.arrayContaining(["On first", "On second"]));
  expect(reloaded.review.state.viewedPaths).toEqual(["edited.txt"]);
});

test("a note survives a failed save once storage recovers", () => {
  const a = new Tab(first);
  const b = new Tab(first);
  writesFail = true;
  a.act((review) => review.saveComment(note("n", "Keep this note", first.snapshotId)));
  writesFail = false;
  b.act((review) => review.setViewed("reviewed.txt", true));
  a.show(second);
  expect(bodies(new Tab(second))).toEqual(["Keep this note"]);
});

test("a rejected save is reported until a later save succeeds", () => {
  const tab = new Tab(first);
  expect(tab.review.saveFailed).toBe(false);

  writesFail = true;
  tab.act((review) => review.saveComment(note("n", "Keep this note", first.snapshotId)));
  expect(tab.review.saveFailed).toBe(true);
  expect(bodies(tab)).toEqual(["Keep this note"]);
  tab.act((review) => review.setViewed("reviewed.txt", true));
  expect(tab.review.saveFailed).toBe(true);
  tab.show(second);
  expect(tab.review.saveFailed).toBe(true);

  writesFail = false;
  tab.act((review) => review.setSelectedPath("reviewed.txt"));
  expect(tab.review.saveFailed).toBe(false);
  expect(bodies(new Tab(second))).toEqual(["Keep this note"]);
});

test("storage that cannot be read is reported from the start until it recovers", () => {
  new Tab(first).act((review) => review.saveComment(note("old", "Earlier", first.snapshotId)));
  readsFail = true;
  const tab = new Tab(first);
  expect(tab.review.saveFailed).toBe(true);
  tab.act((review) => review.saveComment(note("new", "Later", first.snapshotId)));
  expect(tab.review.saveFailed).toBe(true);

  readsFail = false;
  tab.act((review) => review.setViewed("reviewed.txt", true));
  expect(tab.review.saveFailed).toBe(false);
  const reloaded = bodies(new Tab(first));
  expect(reloaded).toHaveLength(2);
  expect(reloaded).toEqual(expect.arrayContaining(["Earlier", "Later"]));
});

test("removing notes and viewed marks still persists", () => {
  const tab = new Tab(first);
  tab.act((review) => review.saveComment(note("n", "Remove me", first.snapshotId)));
  tab.act((review) => review.setViewed("reviewed.txt", true));
  tab.act((review) => review.setViewed("reviewed.txt", false));
  tab.act((review) => review.resetReview());
  const { state } = new Tab(first).review;
  expect(state.commentExports).toEqual([]);
  expect(state.viewedPaths).toEqual([]);
});

/** Leaves one of everything a review can hold on reviewed.txt. */
function fillReview(tab: Tab) {
  tab.act((review) => review.saveComment(note("n", "Remove me", first.snapshotId)));
  tab.act((review) =>
    review.updateAnnotations("reviewed.txt", (rows) => [
      ...rows,
      {
        side: "additions",
        lineNumber: 1,
        metadata: { id: "draft", body: "Half typed", kind: "comment-form" },
      },
    ]),
  );
  tab.act((review) => review.setFileCommentDraft("reviewed.txt", { body: "Half typed" }));
  tab.act((review) => review.setReviewSummary("Overall"));
  tab.act((review) => review.setViewed("reviewed.txt", true));
}

function expectEmptyReview({ review: { state } }: Tab) {
  expect(state.commentExports).toEqual([]);
  expect(state.inlineDrafts).toEqual({});
  expect(state.fileCommentDrafts).toEqual({});
  expect(state.reviewSummary).toBeNull();
  expect(state.viewedPaths).toEqual([]);
}

const removals: Array<[string, (review: UseReviewSessionResult) => void]> = [
  [
    "removing each item",
    (review) => {
      review.deleteComment("n");
      review.updateAnnotations("reviewed.txt", () => []);
      review.setFileCommentDraft("reviewed.txt", { body: "" });
      review.setReviewSummary("");
      review.setViewed("reviewed.txt", false);
    },
  ],
  ["resetting the review", (review) => review.resetReview()],
];

for (const [name, remove] of removals) {
  test(`${name} persists around saves from a tab on an older snapshot`, () => {
    const start = new Tab(first);
    fillReview(start);
    const refreshed = new Tab(first);
    const behind = new Tab(first);
    refreshed.show(second);

    behind.act((review) => review.setSelectedPath("reviewed.txt"));
    refreshed.act(remove);
    behind.act((review) => review.setSelectedPath("edited.txt"));
    refreshed.act((review) => review.setSelectedPath("reviewed.txt"));

    expectEmptyReview(new Tab(second));
  });

  test(`${name} persists when the first save after a reload failed`, () => {
    fillReview(new Tab(first));
    writesFail = true;
    const reloaded = new Tab(second);
    writesFail = false;
    reloaded.act(remove);
    expectEmptyReview(new Tab(second));
  });

  test(`${name} persists when the first save after switching diffs failed`, () => {
    fillReview(new Tab(first));
    const switched = new Tab({ ...first, diffArgs: ["--staged"] });
    writesFail = true;
    switched.show(first);
    writesFail = false;
    switched.act(remove);
    expectEmptyReview(new Tab(first));
  });
}

test("resetting the review clears work saved by a tab this one never showed", () => {
  const other = new Tab(first);
  const resetting = new Tab(first);
  fillReview(other);
  resetting.act((review) => review.resetReview());
  expectEmptyReview(new Tab(first));

  // The other tab's memory must not bring the cleared review back.
  other.act((review) => review.setSelectedPath("reviewed.txt"));
  expectEmptyReview(new Tab(first));
});

test("clearing all notes clears another tab's notes but keeps its progress", () => {
  const other = new Tab(first);
  const clearing = new Tab(first);
  fillReview(other);
  other.act((review) =>
    review.updateAnnotations("reviewed.txt", (rows) =>
      rows.map((row) =>
        row.metadata.id === "n"
          ? { ...row, metadata: { ...row.metadata, kind: "comment-form", editing: true } }
          : row,
      ),
    ),
  );
  expect(other.review.state.inlineDrafts["reviewed.txt"]).toHaveLength(2);
  clearing.act((review) => review.clearComments());

  const { state } = new Tab(first).review;
  expect(state.commentExports).toEqual([]);
  // The open edit goes with its note; the comment still being written stays.
  expect(state.inlineDrafts["reviewed.txt"]?.map(({ metadata }) => metadata.id)).toEqual(["draft"]);
  expect(state.fileCommentDrafts["reviewed.txt"]?.body).toBe("Half typed");
  expect(state.reviewSummary?.body).toBe("Overall");
  expect(state.viewedPaths).toEqual(["reviewed.txt"]);
});

test("a reset that cannot be saved clears another tab's work once storage recovers", () => {
  const other = new Tab(first);
  const resetting = new Tab(first);
  fillReview(other);
  writesFail = true;
  resetting.act((review) => review.resetReview());
  writesFail = false;
  resetting.act((review) => review.setSelectedPath("reviewed.txt"));
  expectEmptyReview(new Tab(first));
});

test("a refreshed tab keeps what a tab on an older snapshot edited and removed", () => {
  const start = new Tab(first);
  for (const id of ["edited", "deleted"]) {
    start.act((review) => review.saveComment(note(id, id, first.snapshotId)));
  }
  start.act((review) => review.setFileCommentDraft("reviewed.txt", { body: "Half typed" }));
  start.act((review) => review.setViewed("reviewed.txt", true));
  const refreshed = new Tab(first);
  const behind = new Tab(first);
  refreshed.show(second);

  behind.act((review) => review.updateComment(note("edited", "Better wording", first.snapshotId)));
  behind.act((review) => review.deleteComment("deleted"));
  behind.act((review) => review.setFileCommentDraft("reviewed.txt", { body: "" }));
  behind.act((review) => review.setViewed("reviewed.txt", false));
  refreshed.act((review) => review.setSelectedPath("reviewed.txt"));

  const reloaded = new Tab(second);
  expect(bodies(reloaded)).toEqual(["Better wording"]);
  expect(reloaded.review.state.fileCommentDrafts).toEqual({});
  expect(reloaded.review.state.viewedPaths).toEqual([]);
});

test("a tab on an older snapshot does not drop work that only fits the new one", () => {
  const withNewFile = {
    ...second,
    files: [...second.files, { path: "new.txt", diffId: "new" }],
  };
  const refreshed = new Tab(first);
  const behind = new Tab(first);
  refreshed.show(withNewFile);
  refreshed.act((review) =>
    review.saveComment({ ...note("n", "On second", "", "edited.txt"), lineNumber: 7 }),
  );
  refreshed.act((review) => review.setFileCommentDraft("new.txt", { body: "Half typed" }));
  refreshed.act((review) => review.setViewed("edited.txt", true));
  behind.act((review) => review.setSelectedPath("reviewed.txt"));
  refreshed.act((review) => review.setSelectedPath("reviewed.txt"));

  const { state } = new Tab(withNewFile).review;
  expect(state.commentExports).toMatchObject([
    { body: "On second", lineNumber: 7, snapshotId: second.snapshotId, status: "open" },
  ]);
  expect(state.fileCommentDrafts["new.txt"]?.body).toBe("Half typed");
  expect(state.viewedPaths).toEqual(["edited.txt"]);
});

test("filters, layout and collapsed files survive a reload into a changed diff", () => {
  const tab = new Tab(first);
  const layout = {
    filters: { ...emptyReviewFilters, path: "reviewed" },
    fileOrder: "size",
    fileViewMode: "list",
    reviewMode: "focus",
    reviewSurface: "accessible",
  } as const;
  tab.act((review) => {
    review.setFilters(layout.filters);
    review.setFileOrder(layout.fileOrder);
    review.setFileViewMode(layout.fileViewMode);
    review.setReviewMode(layout.reviewMode);
    review.setReviewSurface(layout.reviewSurface);
    review.setCollapsed("reviewed.txt", true);
  });
  expect(new Tab(second).review.state).toMatchObject({
    ...layout,
    collapsedPaths: ["reviewed.txt"],
  });
});

test("removing resolved notes keeps open notes and their drafts", () => {
  const tab = new Tab(first);
  fillReview(tab);
  tab.act((review) => review.saveComment(note("done", "Done", first.snapshotId)));
  tab.act((review) =>
    review.updateComment({ ...note("done", "Done", first.snapshotId), status: "resolved" }),
  );
  tab.act((review) => review.removeCommentsByStatus("resolved"));

  const reloaded = new Tab(first);
  expect(bodies(reloaded)).toEqual(["Remove me"]);
  expect(reloaded.review.state.inlineDrafts["reviewed.txt"]).toHaveLength(1);
});

test("deleting stale notes keeps the ones that are not checked yet", () => {
  const tab = new Tab(first);
  for (const id of ["waiting", "confirmed"]) {
    tab.act((review) => review.saveComment(note(id, id, first.snapshotId, "edited.txt")));
  }
  tab.show(second);
  expect(tab.review.state.commentExports.map(({ status }) => status)).toEqual(["stale", "stale"]);

  tab.act((review) => review.removeCommentsByStatus("stale", new Map([["waiting", "checking"]])));
  expect(bodies(tab)).toEqual(["waiting"]);
  expect(new Tab(second).review.state.commentExports).toMatchObject([
    { id: "waiting", status: "stale" },
  ]);
});
