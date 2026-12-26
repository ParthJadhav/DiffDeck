import { expect, test } from "bun:test";
import { processPatch } from "@pierre/diffs";
import { buildHeavyRows } from "../src/client/lib/heavyRows.js";

test("slices across gaps and changes with the same line numbers used for navigation", () => {
  const file = processPatch(`diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -2,3 +2,4 @@
 same
-old
+first
+second
 after
@@ -20,2 +21,1 @@
-removed
 end
`).files[0]!;
  const rows = buildHeavyRows(file);
  const expected = [
    { kind: "gap", label: file.hunks[0]!.hunkSpecs },
    { kind: "context", text: "same", oldNum: 2, newNum: 2 },
    { kind: "delete", text: "old", oldNum: 3 },
    { kind: "add", text: "first", newNum: 3 },
    { kind: "add", text: "second", newNum: 4 },
    { kind: "context", text: "after", oldNum: 4, newNum: 5 },
    { kind: "gap", label: file.hunks[1]!.hunkSpecs },
    { kind: "delete", text: "removed", oldNum: 20 },
    { kind: "context", text: "end", oldNum: 21, newNum: 21 },
  ];
  expect(rows.length).toBe(expected.length);
  for (let start = 0; start <= expected.length; start++) {
    for (let end = start; end <= expected.length + 1; end++) {
      expect(rows.slice(start, end)).toEqual(expected.slice(start, end));
    }
  }
  for (const side of ["additions", "deletions"] as const) {
    for (let line = 1; line <= 22; line++) {
      const key = side === "additions" ? "newNum" : "oldNum";
      expect(rows.indexOfLine({ path: file.name, side, line })).toBe(
        expected.findIndex((row) => row[key] === line),
      );
    }
  }
});
