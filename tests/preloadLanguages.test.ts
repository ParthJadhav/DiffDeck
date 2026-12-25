import { expect, test } from "bun:test";
import { languagesToPreload } from "../src/client/lib/preloadLanguages.js";

test("preloads only common languages used by text diffs, including both sides of renames", () => {
  const files = [
    { path: "src/app.py" },
    { path: "src/main.ts", prevPath: "src/main.js" },
    { path: "src/other.ts" },
    { path: "binary.json", isBinary: true },
    { path: "conflict.css", isUndecidedConflict: true },
    { path: "LICENSE" },
  ];

  expect(languagesToPreload(files)).toEqual(["typescript", "javascript"]);
  expect(languagesToPreload([{ path: "src/app.py" }])).toEqual([]);
});
