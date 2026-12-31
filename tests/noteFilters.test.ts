import { expect, test } from "bun:test";
import type { CommentExportRecord } from "../src/client/lib/commentExport.js";
import { filterNotes } from "../src/client/lib/noteFilters.js";

const base: Omit<CommentExportRecord, "id"> = {
  filePath: "a.ts",
  body: "Check this",
  side: "additions",
  lineNumber: 3,
  contextLines: [],
};
const notes: CommentExportRecord[] = [
  { ...base, id: "a", intent: "blocking" },
  { ...base, id: "b", intent: "nit", status: "resolved" },
  { ...base, id: "c", filePath: "b.ts", intent: "blocking", status: "stale" },
  { ...base, id: "d", scope: "file", intent: "blocking", status: "open" },
  { ...base, id: "e" },
];

test("status counts follow the chosen label and label counts cover the full review", () => {
  const result = filterNotes(notes, "blocking", "open");
  expect(result.labels).toEqual({ all: 5, blocking: 3, nit: 1, fyi: 0, unlabelled: 1 });
  expect(result.counts).toEqual({ all: 3, open: 2, resolved: 0, stale: 1 });
  expect(result.groups).toEqual([["a.ts", [notes[0], notes[3]]]]);
  expect(filterNotes(notes, "blocking", "stale").groups).toEqual([["b.ts", [notes[2]]]]);
  expect(filterNotes(notes, "nit", "open").groups).toEqual([]);
});

test("unlabelled notes stay reachable and clearing the filters restores file and note order", () => {
  expect(filterNotes(notes, "unlabelled", "all").groups).toEqual([["a.ts", [notes[4]]]]);
  expect(filterNotes(notes, "all", "all").groups).toEqual([
    ["a.ts", [notes[0], notes[1], notes[3], notes[4]]],
    ["b.ts", [notes[2]]],
  ]);
});

test("search matches all words across the path and body before counting labels and statuses", () => {
  const result = filterNotes(notes, "blocking", "open", "  CHECK   A.ts ");
  expect(result.labels).toEqual({ all: 4, blocking: 2, nit: 1, fyi: 0, unlabelled: 1 });
  expect(result.counts).toEqual({ all: 2, open: 2, resolved: 0, stale: 0 });
  expect(result.groups).toEqual([["a.ts", [notes[0], notes[3]]]]);
  expect(filterNotes(notes, "all", "all", "b.ts a.ts").groups).toEqual([]);
  expect(filterNotes(notes, "all", "all", "  ")).toEqual(filterNotes(notes, "all", "all"));
});

test("unchecked notes are listed and counted only under All", () => {
  const unchecked = new Map([["c", "checking"] as const]);
  const all = filterNotes(notes, "all", "all", "", unchecked);
  expect(all.counts).toEqual({ all: 5, open: 3, resolved: 1, stale: 0 });
  expect(all.labels.blocking).toBe(3);
  expect(all.groups).toContainEqual(["b.ts", [notes[2]]]);
  expect(filterNotes(notes, "all", "stale", "", unchecked).groups).toEqual([]);
  expect(filterNotes(notes, "all", "open", "b.ts", unchecked).groups).toEqual([]);
});
