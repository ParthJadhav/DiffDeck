import { describe, expect, test } from "bun:test";
import { processPatch, type FileDiffMetadata } from "@pierre/diffs";
import { summarizeDependencyDiff } from "../src/client/lib/dependencyDiff.js";

describe("dependency summaries", () => {
  test("classifies manifest additions, removals, upgrades, and downgrades", () => {
    const result = summarizeDependencyDiff(
      diff(
        "package.json",
        ['{"dependencies":{"old":"2.0.0","removed":"1.0.0","down":"3.0.0"}}'],
        ['{"dependencies":{"old":"2.1.0","added":"1.0.0","down":"2.0.0"}}'],
      ),
    );
    expect(result).toEqual([
      { name: "added", newVersion: "1.0.0", type: "added" },
      { name: "down", oldVersion: "3.0.0", newVersion: "2.0.0", type: "downgraded" },
      { name: "old", oldVersion: "2.0.0", newVersion: "2.1.0", type: "upgraded" },
      { name: "removed", oldVersion: "1.0.0", type: "removed" },
    ]);
  });

  test("reads yarn.lock entries and leaves unparseable versions unclassified", () => {
    const result = summarizeDependencyDiff(
      diff(
        "yarn.lock",
        ['"left-pad@^1.0.0":', '  version "1.0.0"', "beta@^1.0.0:", '  version "1.0.0-beta"'],
        ['"left-pad@^1.0.0":', '  version "1.3.0"', "beta@^1.0.0:", '  version "1.0.0-rc"'],
      ),
    );
    expect(result).toEqual([
      { name: "beta", oldVersion: "1.0.0-beta", newVersion: "1.0.0-rc", type: "changed" },
      { name: "left-pad", oldVersion: "1.0.0", newVersion: "1.3.0", type: "upgraded" },
    ]);
  });

  test("falls back without throwing for malformed files", () => {
    expect(summarizeDependencyDiff(diff("package.json", ["{"], ["not json"]))).toEqual([]);
  });

  test("gives no summary when either side of a complete file is malformed", () => {
    const manifest = '{ "dependencies": { "alpha": "1.0.0" } }';
    const lockfile = '{ "packages": { "node_modules/alpha": { "version": "1.0.0" } } }';
    expect(
      summarizeDependencyDiff(diff("package.json", [manifest], ['  "alpha": "2.0.0"'])),
    ).toEqual([]);
    expect(
      summarizeDependencyDiff(diff("package-lock.json", [lockfile], ['  "version": "2.0.0"'])),
    ).toEqual([]);
  });

  test("treats the empty side of an added or deleted file as having no packages", () => {
    const manifest = ['{ "version": "1.0.0", "dependencies": { "alpha": "1.0.0" } }'];
    const lockfile = ['{ "packages": { "node_modules/alpha": { "version": "1.0.0" } } }'];
    for (const [name, lines] of [
      ["package.json", manifest],
      ["package-lock.json", lockfile],
    ] as const) {
      expect(summarizeDependencyDiff(diff(name, [], lines))).toEqual([
        { name: "alpha", newVersion: "1.0.0", type: "added" },
      ]);
      expect(summarizeDependencyDiff(diff(name, lines, []))).toEqual([
        { name: "alpha", oldVersion: "1.0.0", type: "removed" },
      ]);
    }
  });
});

describe("package-lock.json summaries", () => {
  test("names installed packages and skips root, workspace, and legacy entries", () => {
    const lockfile = (version: string) =>
      JSON.stringify(
        {
          name: "app",
          version,
          lockfileVersion: 2,
          packages: {
            "": { version, dependencies: { alpha: version } },
            "packages/web": { version },
            "node_modules/alpha": {
              version,
              resolved: `https://registry.example/alpha-${version}.tgz`,
              integrity: `sha512-${version}`,
              engines: { node: `>=${version}` },
            },
            "node_modules/@scope/beta": { version },
            "node_modules/web": { resolved: "packages/web", link: true },
          },
          dependencies: { legacy: { version } },
        },
        null,
        2,
      ).split("\n");
    expect(
      summarizeDependencyDiff(diff("package-lock.json", lockfile("1.0.0"), lockfile("2.0.0"))),
    ).toEqual([
      { name: "@scope/beta", oldVersion: "1.0.0", newVersion: "2.0.0", type: "upgraded" },
      { name: "alpha", oldVersion: "1.0.0", newVersion: "2.0.0", type: "upgraded" },
    ]);
  });

  test("compares nested copies by location and merges identical rows", () => {
    const lockfile = (versions: Record<string, string>) => [
      JSON.stringify({
        packages: Object.fromEntries(
          Object.entries(versions).map(([path, version]) => [path, { version }]),
        ),
      }),
    ];
    expect(
      summarizeDependencyDiff(
        diff(
          "package-lock.json",
          lockfile({
            "node_modules/a/node_modules/ms": "1.0.0",
            "node_modules/b/node_modules/ms": "1.0.0",
            "node_modules/c/node_modules/ms": "2.0.0",
            "node_modules/ms": "3.0.0",
          }),
          lockfile({
            "node_modules/a/node_modules/ms": "1.1.0",
            "node_modules/b/node_modules/ms": "1.1.0",
            "node_modules/c/node_modules/ms": "2.1.0",
            "node_modules/ms": "3.0.0",
          }),
        ),
      ),
    ).toEqual([
      { name: "ms", oldVersion: "1.0.0", newVersion: "1.1.0", type: "upgraded" },
      { name: "ms", oldVersion: "2.0.0", newVersion: "2.1.0", type: "upgraded" },
    ]);
  });

  test("reads the package from the entry around a partial version change", () => {
    const result = summarizeDependencyDiff(
      partialDiff(
        "package-lock.json",
        `@@ -1,6 +1,6 @@
 {
   "name": "app",
-  "version": "1.0.0",
+  "version": "1.1.0",
   "lockfileVersion": 3,
   "requires": true,
   "packages": {
@@ -40,9 +40,9 @@
       }
     },
     "node_modules/@scope/alpha": {
-      "version": "1.0.0",
-      "resolved": "https://registry.example/alpha-1.0.0.tgz",
-      "integrity": "sha512-old{",
+      "version": "2.0.0",
+      "resolved": "https://registry.example/alpha-2.0.0.tgz",
+      "integrity": "sha512-new{",
       "license": "MIT"
     },
     "node_modules/beta": {
@@ -80,3 +80,9 @@
       "version": "4.0.0",
       "license": "MIT"
     },
+    "node_modules/gamma/node_modules/beta": {
+      "version": "3.0.0",
+      "engines": {
+        "node": ">=20"
+      }
+    },
`,
      ),
    );
    expect(result).toEqual([
      { name: "@scope/alpha", oldVersion: "1.0.0", newVersion: "2.0.0", type: "upgraded" },
      { name: "beta", newVersion: "3.0.0", type: "added" },
    ]);
  });

  test("gives no summary when a changed version has no visible package", () => {
    expect(
      summarizeDependencyDiff(
        partialDiff(
          "package-lock.json",
          `@@ -12,3 +12,3 @@
     "node_modules/alpha": {
-      "version": "1.0.0",
+      "version": "2.0.0",
       "license": "MIT"
@@ -60 +60 @@
-      "version": "3.0.0",
+      "version": "4.0.0",
`,
        ),
      ),
    ).toEqual([]);
  });

  test("does not report every package as added when a version 1 lockfile is upgraded", () => {
    const upgrade = `@@ -1,10 +1,10 @@
 {
   "name": "app",
-  "lockfileVersion": 1,
+  "lockfileVersion": 3,
-  "dependencies": {
-    "alpha": {
+  "packages": {
+    "node_modules/alpha": {
       "version": "1.0.0",
       "license": "MIT"
     }
   }
 }
`;
    const partial = partialDiff("package-lock.json", upgrade);
    expect(summarizeDependencyDiff(partial)).toEqual([]);
    expect(
      summarizeDependencyDiff(
        diff("package-lock.json", partial.deletionLines, partial.additionLines),
      ),
    ).toEqual([]);
  });
});

describe("partial package.json summaries", () => {
  test("counts only entries inside a visible dependency section", () => {
    const result = summarizeDependencyDiff(
      partialDiff(
        "package.json",
        `@@ -1,12 +1,12 @@
 {
   "name": "app",
-  "version": "1.0.0",
+  "version": "1.1.0",
   "scripts": {
-    "test": "echo {",
+    "test": "echo }",
     "build": "tsc"
   },
   "dependencies": {
-    "@scope/alpha": "^1.0.0",
+    "@scope/alpha": "^2.0.0",
     "beta": "1.0.0"
   },
   "engines": {
@@ -30,5 +30,5 @@
   },
   "devDependencies": {
-    "gamma": "3.0.0"
+    "gamma": "2.0.0"
   }
 }
`,
      ),
    );
    expect(result).toEqual([
      { name: "@scope/alpha", oldVersion: "^1.0.0", newVersion: "^2.0.0", type: "upgraded" },
      { name: "gamma", oldVersion: "3.0.0", newVersion: "2.0.0", type: "downgraded" },
    ]);
  });

  test("keeps a package listed in two sections separate", () => {
    const result = summarizeDependencyDiff(
      partialDiff(
        "package.json",
        `@@ -20,6 +20,6 @@
   "devDependencies": {
-    "react": "18.0.0"
+    "react": "19.0.0"
   },
   "peerDependencies": {
     "react": ">=18"
   }
`,
      ),
    );
    expect(result).toEqual([
      { name: "react", oldVersion: "18.0.0", newVersion: "19.0.0", type: "upgraded" },
    ]);
  });

  test("gives no summary when a changed entry's section is out of view", () => {
    // The first hunk ends inside "dependencies", but the gap hides that the
    // second one is in "scripts".
    expect(
      summarizeDependencyDiff(
        partialDiff(
          "package.json",
          `@@ -10,4 +10,4 @@
   "dependencies": {
-    "alpha": "1.0.0",
+    "alpha": "2.0.0",
     "beta": "1.0.0",
     "gamma": "1.0.0",
@@ -30,3 +30,3 @@
     "lint": "oxlint",
-    "test": "jest"
+    "test": "vitest"
   },
`,
        ),
      ),
    ).toEqual([]);
  });

  test("gives no summary when a renamed section continues out of view", () => {
    expect(
      summarizeDependencyDiff(
        partialDiff(
          "package.json",
          `@@ -10,4 +10,4 @@
   },
-  "dependencies": {
+  "devDependencies": {
     "alpha": "1.0.0",
     "beta": "1.0.0",
`,
        ),
      ),
    ).toEqual([]);
  });

  test("does not count a dependency section nested under another key", () => {
    const manifest = `@@ -10,5 +10,5 @@
   "dependencies": {
-    "alpha": "1.0.0"
+    "alpha": "2.0.0"
   },
   "engines": {
     "node": ">=20"
`;
    const visiblyNested = `@@ -30,5 +30,5 @@
     "packageExtensions": {
       "beta@1": {
         "dependencies": {
-          "gamma": "1.0.0"
+          "gamma": "2.0.0"
         }
`;
    expect(summarizeDependencyDiff(partialDiff("package.json", manifest + visiblyNested))).toEqual([
      { name: "alpha", oldVersion: "1.0.0", newVersion: "2.0.0", type: "upgraded" },
    ]);

    // With the outer keys out of view, only the indentation shows the nesting.
    const nestedOutOfView = `@@ -30,3 +30,3 @@
         "dependencies": {
-          "gamma": "1.0.0"
+          "gamma": "2.0.0"
         }
`;
    expect(
      summarizeDependencyDiff(partialDiff("package.json", manifest + nestedOutOfView)),
    ).toEqual([]);
  });

  test("summarizes a manifest added in a staged or commit-range diff", () => {
    expect(
      summarizeDependencyDiff(
        partialDiff(
          "package.json",
          `@@ -0,0 +1,6 @@
+{
+  "version": "1.0.0",
+  "dependencies": {
+    "alpha": "1.0.0"
+  }
+}
`,
        ),
      ),
    ).toEqual([{ name: "alpha", newVersion: "1.0.0", type: "added" }]);
  });
});

function partialDiff(name: string, hunks: string): FileDiffMetadata {
  const patch = `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${hunks}`;
  return processPatch(patch, "test", true).files[0]!;
}

function diff(name: string, deletionLines: string[], additionLines: string[]): FileDiffMetadata {
  return {
    name,
    type: "change",
    hunks: [],
    deletionLines,
    additionLines,
    isPartial: false,
  } as FileDiffMetadata;
}
