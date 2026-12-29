import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { processPatch } from "@pierre/diffs";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildDiffSession,
  buildDiffSessionFromRawDiff,
  getRawDiff,
  getRawDiffAsync,
  resolveRepoRoot,
} from "../src/server/git.js";
import { headDiffArgs, rootDiffArgs } from "../src/server/pathspecs.js";
import { readImageSide } from "../src/server/repositoryActions.js";
import { readIndexBatch } from "../src/server/indexBatch.js";

const tempRepos: string[] = [];

afterEach(() => {
  for (const repo of tempRepos.splice(0)) {
    rmSync(repo, { recursive: true, force: true });
  }
});

function runGit(repo: string, args: string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 50,
  });

  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed`);
  }

  return result.stdout;
}

async function createRepoWithQuotedPathDiff(path: string): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-quoted-path-"));
  tempRepos.push(repo);

  runGit(repo, ["init", "-q"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test"]);

  const absolutePath = join(repo, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, "one\n-- old content\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);

  writeFileSync(absolutePath, "one\n++ new content\n");
  return repo;
}

async function createRepoWithModifiedFile(path: string): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-modified-path-"));
  tempRepos.push(repo);

  runGit(repo, ["init", "-q"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test"]);

  const absolutePath = join(repo, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, "old\n");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-qm", "initial"]);

  writeFileSync(absolutePath, "new\n");
  return repo;
}

describe("buildDiffSession", () => {
  test("normalizes quoted git path headers before parsing", async () => {
    const weirdPath = "dir/weird\ttab\\slash\nline.txt";
    const repo = await createRepoWithQuotedPathDiff(weirdPath);
    const rawDiff = runGit(repo, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--find-renames",
      "--submodule=diff",
      "--binary",
      "--no-color",
      "--no-ext-diff",
    ]);

    expect(rawDiff).toContain('"a/dir/weird\\ttab\\\\slash\\nline.txt"');
    const upstream = processPatch(rawDiff, "upstream-repro", true);
    expect(upstream.files[0]?.name).not.toBe(weirdPath);

    const session = buildDiffSession(repo, repo, []);
    expect(session.files).toHaveLength(1);
    expect(session.files[0]).toMatchObject({
      path: weirdPath,
      changeType: "change",
      gitStatus: "modified",
      additions: 1,
      deletions: 1,
    });
    expect(session.fileDiffs.get(weirdPath)?.name).toBe(weirdPath);
  });

  test("normalizes mixed quoted and unquoted rename headers", async () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-mixed-quoted-rename-"));
    tempRepos.push(repo);

    runGit(repo, ["init", "-q"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);

    writeFileSync(join(repo, "plain.txt"), "same content\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "initial"]);
    runGit(repo, ["mv", "plain.txt", "weird\ttab.txt"]);

    const rawDiff = runGit(repo, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--cached",
      "--find-renames",
      "--submodule=diff",
      "--binary",
      "--no-color",
      "--no-ext-diff",
    ]);

    expect(rawDiff).toContain('diff --git a/plain.txt "b/weird\\ttab.txt"');
    const upstream = processPatch(rawDiff, "upstream-repro", true);
    expect(upstream.files[0]?.name).not.toBe("weird\ttab.txt");

    const session = buildDiffSession(repo, repo, ["--cached"]);
    expect(session.files).toHaveLength(1);
    expect(session.files[0]).toMatchObject({
      path: "weird\ttab.txt",
      prevPath: "plain.txt",
      changeType: "rename-pure",
      gitStatus: "renamed",
      additions: 0,
      deletions: 0,
    });
    expect(session.fileDiffs.get("weird\ttab.txt")?.prevName).toBe("plain.txt");
  });

  test("mode-only changes preserve embedded b/ separators without file markers", async () => {
    const path = "folder b/sub b/name.txt";
    const repo = await createRepoWithModifiedFile(path);
    runGit(repo, ["restore", "--worktree", "--", path]);
    runGit(repo, ["update-index", "--chmod=+x", "--", path]);
    const raw = runGit(repo, ["diff", "--cached", "--no-color"]);
    expect(raw).toContain("old mode 100644");
    expect(raw).not.toContain("+++");
    const session = buildDiffSessionFromRawDiff(repo, repo, ["HEAD"], raw);
    expect(session.files.map((file) => file.path)).toEqual([path]);
    expect(session.fileDiffs.get(path)?.prevName).toBeUndefined();
  });

  test("uses file marker paths when unquoted diff headers contain b/ inside the path", async () => {
    const weirdPath = "folder b/name.txt";
    const repo = await createRepoWithModifiedFile(weirdPath);
    const rawDiff = runGit(repo, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--find-renames",
      "--submodule=diff",
      "--binary",
      "--no-color",
      "--no-ext-diff",
    ]);

    expect(rawDiff).toContain("diff --git a/folder b/name.txt b/folder b/name.txt");

    const session = buildDiffSession(repo, repo, []);
    expect(session.files).toHaveLength(1);
    expect(session.files[0]).toMatchObject({
      path: weirdPath,
      changeType: "change",
      gitStatus: "modified",
      additions: 1,
      deletions: 1,
    });
    expect(session.fileDiffs.get(weirdPath)?.name).toBe(weirdPath);
  });

  test("debug mode logs line-numbered raw diff context", async () => {
    const repo = await createRepoWithModifiedFile("src/example.txt");
    const logs: string[] = [];

    const session = buildDiffSession(repo, repo, [], {
      debug: true,
      log: (message) => logs.push(message),
    });

    expect(session.files).toHaveLength(1);
    expect(logs.some((line) => line.includes("file 1: lines 1-"))).toBe(true);
    expect(logs.some((line) => line.includes("header: diff --git a/src/example.txt"))).toBe(true);
  });

  test("builds worktree, cached, commit, and symmetric range sessions consistently", async () => {
    const repo = await createRepoWithModifiedFile("nested/example.txt");
    expect(resolveRepoRoot(join(repo, "nested"))).toBe(realpathSync(repo));
    expect(await getRawDiffAsync(repo, [])).toBe(getRawDiff(repo, []));

    const worktree = buildDiffSession(repo, join(repo, "nested"), []);
    expect(worktree.currentDirectory).toBe("nested");
    expect(worktree.files.map((file) => file.path)).toEqual(["nested/example.txt"]);

    runGit(repo, ["add", "nested/example.txt"]);
    const cached = buildDiffSession(repo, repo, ["--cached"]);
    expect(cached.files).toHaveLength(1);
    runGit(repo, ["commit", "-qm", "update"]);

    for (const args of [["HEAD~1", "HEAD"], ["HEAD~1...HEAD"]]) {
      const range = buildDiffSession(repo, repo, args);
      expect(range.files[0]).toMatchObject({
        additions: 1,
        deletions: 1,
        path: "nested/example.txt",
      });
      expect(range.snapshotId).not.toBe(worktree.snapshotId);
    }
  });

  test("ignores repository diff prefixes without exposing parser placeholder paths", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-custom-prefix-"));
    tempRepos.push(repo);
    runGit(repo, ["init", "-q", "-b", "master"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);

    writeFileSync(join(repo, "script.sh"), "#!/bin/sh\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "baseline"]);
    runGit(repo, ["update-index", "--chmod=+x", "script.sh"]);
    runGit(repo, ["commit", "-qm", "make executable"]);

    runGit(repo, ["config", "diff.srcPrefix", "old/"]);
    runGit(repo, ["config", "diff.dstPrefix", "new/"]);

    const rawDiff = getRawDiff(repo, ["master~1", "master"]);
    expect(rawDiff).toStartWith("diff --git a/script.sh b/script.sh");
    expect(rawDiff).not.toContain("diff --git old/script.sh new/script.sh");

    const session = buildDiffSession(repo, repo, ["master~1", "master"]);
    expect(session.files.map((file) => file.path)).toEqual(["script.sh"]);
    expect([...session.fileDiffs.keys()]).toEqual(["script.sh"]);
    expect(session.files.some((file) => file.path.startsWith(".diffdeck-parser-path/"))).toBe(
      false,
    );
  });

  test("keeps conflicted files in the review after their markers are gone", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-resolved-"));
    tempRepos.push(repo);
    const write = (path: string, contents: string) => writeFileSync(join(repo, path), contents);
    const paths = ["resolved.txt", "café.txt", "deleted-by-them.txt"];
    runGit(repo, ["init", "-q", "-b", "main"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    for (const path of paths) write(path, "base\n");
    write("a-normal.txt", "before\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "base"]);
    runGit(repo, ["checkout", "-qb", "incoming"]);
    write("resolved.txt", "incoming\n");
    write("café.txt", "incoming\n");
    runGit(repo, ["rm", "-q", "deleted-by-them.txt"]);
    runGit(repo, ["commit", "-qam", "incoming"]);
    runGit(repo, ["checkout", "-q", "main"]);
    for (const path of paths) write(path, "current\n");
    runGit(repo, ["commit", "-qam", "current"]);
    spawnSync("git", ["-C", repo, "merge", "incoming"], { encoding: "utf8" });
    write("resolved.txt", "current\nand incoming\n");
    write("a-normal.txt", "after\n");

    const session = buildDiffSession(repo, repo, []);
    const file = (path: string) => session.files.find((entry) => entry.path === path);
    expect(session.files).toHaveLength(4);
    expect(file("resolved.txt")).toMatchObject({ additions: 1, deletions: 0 });
    expect(file("resolved.txt")?.hasMergeConflicts).toBeUndefined();
    expect(session.fileDiffs.has("resolved.txt")).toBe(true);
    expect(file("café.txt")).toMatchObject({ hasMergeConflicts: true });
    expect(session.unresolvedFiles.get("café.txt")).toContain("<<<<<<<");
    expect(file("deleted-by-them.txt")).toMatchObject({ isUndecidedConflict: true });

    // --theirs already prints an ordinary patch for these files.
    const theirs = buildDiffSession(repo, repo, ["--theirs"]);
    expect(theirs.files.filter((f) => f.path === "resolved.txt")).toHaveLength(1);
    expect(theirs.fileDiffs.get("resolved.txt")?.deletionLines.join("")).toBe("incoming\n");

    // The reviewer's other options still apply.
    expect(
      buildDiffSession(repo, repo, ["-R"]).files.find((f) => f.path === "resolved.txt"),
    ).toMatchObject({ additions: 0, deletions: 1 });

    // An option's separate value is not a revision to compare with.
    expect(
      buildDiffSession(repo, repo, ["--diff-algorithm", "histogram"]).files.find(
        (f) => f.path === "resolved.txt",
      ),
    ).toMatchObject({ additions: 1, deletions: 0 });

    expect(headDiffArgs(["-S", "--ours", "--ours"])).toEqual(["-S", "--ours", "HEAD"]);

    expect(buildDiffSession(repo, repo, ["café.txt"]).files).toMatchObject([
      { path: "café.txt", hasMergeConflicts: true },
    ]);

    // A commit range and a pathspec do not cover the working tree's conflicts.
    expect(buildDiffSession(repo, repo, ["main~1", "main"]).files.map((f) => f.path)).not.toContain(
      "a-normal.txt",
    );
    expect(buildDiffSession(repo, repo, ["--", "a-normal.txt"]).files).toHaveLength(1);
    // The index holds no resolution yet, so a staged review must not show the working copy.
    const staged = buildDiffSession(repo, repo, ["--cached"]);
    expect(staged.files.find((f) => f.path === "resolved.txt")).toMatchObject({
      additions: 0,
      isUndecidedConflict: true,
    });
  });

  test("a conflict inside a submodule is not one of this repository's", async () => {
    const source = await createRepoWithModifiedFile("inner.txt");
    runGit(source, ["branch", "-M", "main"]);
    runGit(source, ["commit", "-qam", "current"]);
    const repo = await createRepoWithModifiedFile("a.txt");
    runGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "lib"]);
    runGit(repo, ["commit", "-qm", "add submodule"]);
    const submodule = join(repo, "lib");
    writeFileSync(join(submodule, "inner.txt"), "local\n");
    const pick = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
    runGit(submodule, [...pick, "commit", "-qam", "local"]);
    runGit(submodule, ["checkout", "-q", "HEAD~2"]);
    spawnSync("git", ["-C", submodule, ...pick, "cherry-pick", "main"], { encoding: "utf8" });
    expect(runGit(submodule, ["ls-files", "-u"])).not.toBe("");

    for (const args of [[], ["HEAD"], ["--cached"]]) {
      const session = buildDiffSession(repo, repo, args);
      expect(session.unresolvedFiles.size).toBe(0);
      expect(session.files.some((file) => file.hasMergeConflicts)).toBe(false);
    }
  });

  test("does not report conflicts when the reviewer's filter hides every change", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-filter-"));
    tempRepos.push(repo);
    const write = (path: string, contents: string) => writeFileSync(join(repo, path), contents);
    runGit(repo, ["init", "-q", "-b", "main"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    write("a.txt", "one two\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "base"]);
    write("a.txt", "one  two\n");

    for (const filter of [["--diff-filter=M"], ["--diff-filter", "M"]]) {
      expect(buildDiffSession(repo, repo, filter, { whitespaceMode: "ignore-all" }).files).toEqual(
        [],
      );
    }
  });

  test("resolves pathspecs from the folder the command ran in", async () => {
    const repo = await createRepoWithModifiedFile("src/a.ts");
    const folder = join(repo, "src");
    const paths = (args: string[]) => buildDiffSession(repo, folder, args).files.map((f) => f.path);
    expect(paths(["--", "a.ts"])).toEqual(["src/a.ts"]);
    expect(paths(["--", "src/a.ts"])).toEqual([]);
    expect(paths([])).toEqual(["src/a.ts"]);
  });

  test("rewrites pathspecs so that Git selects the same files from the root", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-pathspecs-"));
    tempRepos.push(repo);
    runGit(repo, ["init", "-q", "-b", "main"]);
    const files = ["a.txt", "lib/d.txt", "app/i/a.txt"];
    for (const folder of ["src", "app/[id]"]) {
      files.push(`${folder}/a.txt`, `${folder}/b.txt`, `${folder}/in/c.txt`);
    }
    for (const file of files) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), "base\n");
    }
    runGit(repo, ["add", "."]);
    runGit(repo, ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "base"]);
    for (const file of files) writeFileSync(join(repo, file), "changed\n");

    const forms = [
      ["--", "a.txt"],
      ["--", "."],
      ["--", "../a.txt", "in/"],
      ["--", "*.txt"],
      ["--", ":!a.txt"],
      ["--", ":^in"],
      ["--", ":/a.txt"],
      ["--", ":(top)lib"],
      ["--", ":(exclude)in"],
      ["--", ":(top,exclude)src"],
      ["--", ":(glob)*.txt"],
      ["--", ":(glob)*.txt", ":!b.txt"],
      ["--", join(repo, "lib")],
      ["a.txt"],
      ["HEAD", "in"],
      ["HEAD", "a.txt", "b.txt"],
      ["HEAD"],
      [],
    ];
    const names = (directory: string, args: string[]) =>
      runGit(directory, ["diff", "--name-only", ...args]);
    for (const folder of ["src", "app/[id]"]) {
      const directory = join(repo, folder);
      for (const args of forms) {
        const rewritten = rootDiffArgs(repo, directory, args);
        expect({ args, files: names(repo, rewritten) }).toEqual({
          args,
          files: names(directory, args),
        });
      }
    }
    expect(rootDiffArgs(repo, repo, ["--", "a.txt"])).toEqual(["--", "a.txt"]);
    // Only the reviewer's own path ignores case, not the folder in front of it.
    expect(rootDiffArgs(repo, join(repo, "src"), ["--", ":(icase)a.txt"])).toEqual([
      "--",
      ":(icase,prefix:4)src/a.txt",
    ]);
    expect(rootDiffArgs(repo, join(repo, "日本語[id]"), ["--", "a.txt"])).toEqual([
      "--",
      ":(prefix:14)日本語[id]/a.txt",
    ]);
    expect(rootDiffArgs(repo, join(repo, "src"), ["--", ":(icase)../src/a.txt"])).toEqual([
      "--",
      ":(icase)src/a.txt",
    ]);
    // Paths given without "--" are told apart from revisions, at the root as well.
    expect(rootDiffArgs(repo, repo, ["HEAD", "a.txt"])).toEqual(["HEAD", "--", "a.txt"]);
    expect(rootDiffArgs(repo, join(repo, "src"), ["*.txt"])).toEqual(["--", "src/*.txt"]);
    // "a.txt" is the value of -O here, not a path to review.
    expect(rootDiffArgs(repo, join(repo, "src"), ["-O", "a.txt"])).toEqual(["-O", "a.txt"]);
    // -R is the text being searched for here, not a reversed diff.
    writeFileSync(join(repo, "a.txt"), "-R\n");
    expect(buildDiffSession(repo, repo, ["-S", "-R"]).files.map((file) => file.path)).toEqual([
      "a.txt",
    ]);
  });

  test("shows both sides of a conflicted image that has been replaced", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-conflict-image-"));
    tempRepos.push(repo);
    const image = (label: string) =>
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, ...Buffer.from(label)]);
    const commit = (label: string) => {
      writeFileSync(join(repo, "logo.png"), image(label));
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-qm", label]);
    };
    runGit(repo, ["init", "-q", "-b", "main"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    commit("base");
    runGit(repo, ["checkout", "-qb", "incoming"]);
    commit("incoming");
    runGit(repo, ["checkout", "-q", "main"]);
    commit("current");
    spawnSync("git", ["-C", repo, "merge", "incoming"], { encoding: "utf8" });
    expect(buildDiffSession(repo, repo, []).files).toMatchObject([
      { path: "logo.png", hasMergeConflicts: true, isUndecidedConflict: true },
    ]);
    writeFileSync(join(repo, "logo.png"), image("combined"));

    const session = buildDiffSession(repo, repo, []);
    expect(session.files).toMatchObject([{ path: "logo.png", isBinary: true }]);
    expect(readImageSide(session, "normal", "logo.png", "old")).toEqual(image("current"));
    expect(readImageSide(session, "normal", "logo.png", "new")).toEqual(image("combined"));
  });

  test("parses diffs whatever the reviewer's Git output settings are", async () => {
    const repo = await createRepoWithModifiedFile("src/a.ts");
    writeFileSync(join(repo, "src/a.ts"), "one\n\ntwo\n\nthree\n");
    runGit(repo, ["commit", "-qam", "blank lines"]);
    writeFileSync(join(repo, "src/a.ts"), "one\n\nTWO\n\nthree\n");
    runGit(repo, ["config", "diff.suppressBlankEmpty", "true"]);
    runGit(repo, ["config", "diff.relative", "true"]);
    const [file] = buildDiffSession(repo, join(repo, "src"), []).files;
    expect(file).toMatchObject({ path: "src/a.ts", additions: 1, deletions: 1 });
  });

  test("keeps the contents of a changed binary out of the raw diff", async () => {
    const repo = await createRepoWithModifiedFile("a.txt");
    // Line separators are ordinary characters in a file name.
    const path = "line\u2028separator.bin";
    writeFileSync(join(repo, path), randomBytes(256 * 1024));
    runGit(repo, ["add", path]);
    runGit(repo, ["commit", "-qm", "binary"]);
    writeFileSync(join(repo, path), randomBytes(256 * 1024));

    for (const args of [[], ["HEAD"], ["--compact-summary"]]) {
      const session = buildDiffSession(repo, repo, args);
      expect(session.rawDiff.length).toBeLessThan(1000);
      // Saved reviews recognize a file by its diff, which has always held short ids for text.
      expect(session.rawDiff).not.toMatch(/[0-9a-f]{40}/);
      expect(session.files).toMatchObject([
        { path: "a.txt", additions: 1, deletions: 1 },
        { path, isBinary: true },
      ]);
    }
  });

  test("classifies binary changes and unresolved merge conflicts", () => {
    const binaryRepo = mkdtempSync(join(tmpdir(), "diffdeck-binary-"));
    tempRepos.push(binaryRepo);
    runGit(binaryRepo, ["init", "-q", "-b", "main"]);
    runGit(binaryRepo, ["config", "user.email", "test@example.com"]);
    runGit(binaryRepo, ["config", "user.name", "Test"]);
    writeFileSync(join(binaryRepo, "asset.bin"), Buffer.from([0, 1, 2, 3]));
    runGit(binaryRepo, ["add", "."]);
    runGit(binaryRepo, ["commit", "-qm", "initial"]);
    writeFileSync(join(binaryRepo, "asset.bin"), Buffer.from([0, 1, 9, 3]));
    expect(buildDiffSession(binaryRepo, binaryRepo, []).files[0]).toMatchObject({
      isBinary: true,
      path: "asset.bin",
    });

    const conflictRepo = mkdtempSync(join(tmpdir(), "diffdeck-conflict-"));
    tempRepos.push(conflictRepo);
    runGit(conflictRepo, ["init", "-q", "-b", "main"]);
    runGit(conflictRepo, ["config", "user.email", "test@example.com"]);
    runGit(conflictRepo, ["config", "user.name", "Test"]);
    writeFileSync(join(conflictRepo, "conflict.txt"), "base\n");
    writeFileSync(join(conflictRepo, "normal.txt"), "before\n");
    runGit(conflictRepo, ["add", "."]);
    runGit(conflictRepo, ["commit", "-qm", "base"]);
    runGit(conflictRepo, ["checkout", "-qb", "incoming"]);
    writeFileSync(join(conflictRepo, "conflict.txt"), "incoming\n");
    runGit(conflictRepo, ["commit", "-qam", "incoming"]);
    runGit(conflictRepo, ["checkout", "-q", "main"]);
    writeFileSync(join(conflictRepo, "conflict.txt"), "current\n");
    runGit(conflictRepo, ["commit", "-qam", "current"]);
    const merge = spawnSync("git", ["-C", conflictRepo, "merge", "incoming"], {
      encoding: "utf8",
    });
    expect(merge.status).not.toBe(0);
    writeFileSync(join(conflictRepo, "normal.txt"), "after\n");
    const conflict = buildDiffSession(conflictRepo, conflictRepo, []);
    expect(conflict.files.find((file) => file.path === "conflict.txt")).toMatchObject({
      hasMergeConflicts: true,
      path: "conflict.txt",
    });
    expect(conflict.files.find((file) => file.path === "normal.txt")).toMatchObject({
      additions: 1,
      deletions: 1,
    });
    expect(conflict.unresolvedFiles.get("conflict.txt")).toContain("<<<<<<< HEAD");
  });

  test("shows the real change in a file that merely contains conflict markers", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-marker-text-"));
    tempRepos.push(repo);
    const markers = "<<<<<<< ours\nleft\n=======\nright\n>>>>>>> theirs\n";
    const write = (contents: string) => writeFileSync(join(repo, "guide.md"), contents);
    runGit(repo, ["init", "-q", "-b", "main"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    write(`intro\n${markers}`);
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "base"]);
    write(`intro\nsecond\n${markers}`);
    runGit(repo, ["commit", "-qam", "second"]);
    write(`intro\nsecond\nthird\nfourth\n${markers}`);

    const expectOrdinaryChange = (args: string[], additions: number) => {
      const session = buildDiffSession(repo, repo, args);
      expect(session.files).toHaveLength(1);
      expect(session.files[0]).toMatchObject({ path: "guide.md", additions, deletions: 0 });
      expect(session.files[0]?.hasMergeConflicts).toBeUndefined();
      expect(session.unresolvedFiles.size).toBe(0);
    };
    expectOrdinaryChange([], 2);
    expectOrdinaryChange(["HEAD"], 2);
    expectOrdinaryChange(["main~1", "main"], 1);
    expectOrdinaryChange(["main~1...main"], 1);
    runGit(repo, ["add", "."]);
    expectOrdinaryChange(["--cached"], 2);
  });

  test("flags only the files Git lists as unmerged when comparing with HEAD", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-conflict-head-"));
    tempRepos.push(repo);
    const markers = "<<<<<<< ours\nleft\n=======\nright\n>>>>>>> theirs\n";
    const write = (path: string, contents: string) => writeFileSync(join(repo, path), contents);
    runGit(repo, ["init", "-q", "-b", "main"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    write("café.txt", "base\n");
    write("guide.md", markers);
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "base"]);
    runGit(repo, ["checkout", "-qb", "incoming"]);
    write("café.txt", "incoming\n");
    runGit(repo, ["commit", "-qam", "incoming"]);
    runGit(repo, ["checkout", "-q", "main"]);
    write("café.txt", "current\n");
    runGit(repo, ["commit", "-qam", "current"]);
    const merge = spawnSync("git", ["-C", repo, "merge", "incoming"], { encoding: "utf8" });
    expect(merge.status).not.toBe(0);
    write("guide.md", `intro\n${markers}`);

    // An option's separate value is not a second revision.
    for (const args of [["HEAD"], ["main~1"], ["--diff-algorithm", "histogram", "HEAD"]]) {
      const session = buildDiffSession(repo, repo, args);
      const file = (path: string) => session.files.find((entry) => entry.path === path);
      expect(session.files).toHaveLength(2);
      expect(file("café.txt")).toMatchObject({ hasMergeConflicts: true });
      expect(file("guide.md")).toMatchObject({ additions: 1, deletions: 0 });
      expect(file("guide.md")?.hasMergeConflicts).toBeUndefined();
      expect([...session.unresolvedFiles.keys()]).toEqual(["café.txt"]);
      expect(session.unresolvedFiles.get("café.txt")).toContain("<<<<<<< HEAD");
    }

    // Commits do not hold the working tree's conflict.
    for (const args of [
      ["main~1", "main"],
      ["main~1..main"],
      ["main^!"],
      ["main^-"],
      ["main^-1"],
    ]) {
      const session = buildDiffSession(repo, repo, args);
      expect(session.files).toMatchObject([{ path: "café.txt", additions: 1, deletions: 1 }]);
      expect(session.files[0]?.hasMergeConflicts).toBeUndefined();
      expect(session.unresolvedFiles.size).toBe(0);
    }
  });

  test("coalesces file-to-symlink type changes without reading the symlink target", () => {
    const root = mkdtempSync(join(tmpdir(), "diffdeck-symlink-type-change-"));
    tempRepos.push(root);
    const repo = join(root, "repo");
    runGit(root, ["init", "-q", "-b", "main", repo]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    writeFileSync(join(repo, "type-change"), "ordinary file\n");
    writeFileSync(join(root, "outside-secret.txt"), "must never enter the diff\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "baseline"]);
    rmSync(join(repo, "type-change"));
    symlinkSync("../outside-secret.txt", join(repo, "type-change"));

    const session = buildDiffSession(repo, repo, []);
    expect(session.files.filter((file) => file.path === "type-change")).toEqual([
      expect.objectContaining({
        additions: 1,
        changeType: "change",
        deletions: 1,
        gitStatus: "modified",
      }),
    ]);
    const fileDiff = session.fileDiffs.get("type-change");
    expect(fileDiff?.deletionLines.join("")).toContain("ordinary file");
    expect(fileDiff?.additionLines.join("")).toContain("../outside-secret.txt");
    expect(fileDiff?.additionLines.join("")).not.toContain("must never enter the diff");
  });

  test("names the new files a working-tree review leaves out, without touching the index", async () => {
    const repo = await createRepoWithModifiedFile("src/tracked.txt");
    const write = (path: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), "new\n");
    };
    writeFileSync(join(repo, ".git/info/exclude"), "*.log\n");
    const before = buildDiffSession(repo, repo, []);
    expect(before.newFiles).toBeUndefined();

    for (const path of ["build.log", "root.txt", "src/a.txt", "src/deep/b.txt"]) write(path);
    // Another repository's files cannot be added to this one.
    runGit(repo, ["init", "-q", "nested"]);
    write("nested/inner.txt");
    const index = readFileSync(join(repo, ".git/index"));

    const session = buildDiffSession(repo, repo, []);
    expect(session.newFiles).toEqual({
      count: 3,
      paths: ["root.txt", "src/a.txt", "src/deep/b.txt"],
      command: "git add -N -- root.txt src/a.txt src/deep/b.txt",
    });
    expect(session.files).toEqual(before.files);
    expect(session.rawDiff).toBe(before.rawDiff);
    expect(session.snapshotId).toBe(before.snapshotId);
    expect(readFileSync(join(repo, ".git/index")).equals(index)).toBe(true);

    // A single revision still compares with the working tree.
    expect(buildDiffSession(repo, repo, ["HEAD"]).newFiles?.count).toBe(3);
    // Names stay relative to the repository, the command to the folder it is run in.
    expect(buildDiffSession(repo, join(repo, "src"), []).newFiles).toMatchObject({
      count: 3,
      command: "git add -N -- ../root.txt a.txt deep/b.txt",
    });
    expect(buildDiffSession(repo, join(repo, "src"), ["--", ".", ":!deep"]).newFiles).toEqual({
      count: 1,
      paths: ["src/a.txt"],
      command: "git add -N -- a.txt",
    });
    expect(buildDiffSession(repo, repo, ["--", "src/tracked.txt"]).newFiles).toBeUndefined();

    runGit(repo, ["commit", "-qam", "second"]);
    for (const args of [["--cached"], ["--staged"], ["HEAD~1", "HEAD"], ["HEAD~1..HEAD"]]) {
      expect(buildDiffSession(repo, repo, args).newFiles).toBeUndefined();
    }
  });

  test("the suggested command includes exactly the files it names", async () => {
    const repo = await createRepoWithModifiedFile("app/tracked.txt");
    const start = join(repo, "app");
    const named = [":colon.txt", "[id].txt", "it's new.txt", "line\nbreak.txt"];
    for (const name of named) writeFileSync(join(start, name), "new\n");
    // Read as a pattern, [id].txt would also add this file.
    writeFileSync(join(start, "i.txt"), "new\n");

    const { newFiles } = buildDiffSession(repo, start, ["--", ".", ":!i.txt"]);
    expect(newFiles?.paths).toEqual(named.map((name) => `app/${name}`));
    const run = spawnSync("bash", ["-c", newFiles!.command], { cwd: start, encoding: "utf8" });
    expect(run.stderr).toBe("");

    const session = buildDiffSession(repo, start, []);
    expect(session.files.map((file) => file.path)).toEqual([
      ...named.map((name) => `app/${name}`),
      "app/tracked.txt",
    ]);
    expect(session.newFiles?.paths).toEqual(["app/i.txt"]);
  });

  test("returns an empty session for a clean repository and reports invalid repositories", async () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-clean-"));
    tempRepos.push(repo);
    runGit(repo, ["init", "-q", "-b", "main"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    writeFileSync(join(repo, "README.md"), "clean\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-qm", "initial"]);
    expect(buildDiffSession(repo, repo, []).files).toEqual([]);
    expect(() => resolveRepoRoot(join(repo, "missing"))).toThrow("cannot change to");
    await expect(getRawDiffAsync(join(repo, "missing"), [])).rejects.toThrow("cannot change to");
  });

  test("reports bounded raw context when upstream parsing fails", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-malformed-patch-"));
    tempRepos.push(repo);
    runGit(repo, ["init", "-q", "-b", "main"]);
    const malformed = [
      "diff --git a/file.txt b/file.txt",
      "--- a/file.txt",
      "+++ b/file.txt",
      "@@ malformed",
      "+oops",
      "",
    ].join("\n");

    try {
      buildDiffSessionFromRawDiff(repo, repo, ["HEAD~1...HEAD"], malformed);
      throw new Error("Expected malformed patch parsing to fail.");
    } catch (error) {
      expect(error).toMatchObject({ message: "Failed to parse git diff output." });
      const details = (error as { details?: string[] }).details ?? [];
      expect(details).toContain("git diff args: HEAD~1...HEAD");
      expect(details.some((line) => line.includes("raw diff:"))).toBe(true);
      expect(details.some((line) => line.includes("file 1: lines"))).toBe(true);
      expect(details).toContain("nearest raw diff lines:");
      expect(details.some((line) => line.includes("diff --git a/file.txt"))).toBe(true);
    }
  });

  test("rejects unresolved parser paths instead of exposing internal placeholders", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-unresolved-path-"));
    tempRepos.push(repo);
    runGit(repo, ["init", "-q", "-b", "main"]);
    const rawDiff = [
      "diff --git old/script.sh new/script.sh",
      "old mode 100644",
      "new mode 100755",
      "",
    ].join("\n");

    expect(() => buildDiffSessionFromRawDiff(repo, repo, ["main"], rawDiff)).toThrow(
      "Unable to resolve a changed file path.",
    );
  });

  test("keeps full index context across batches, unusual paths and missing entries", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-index-batch-"));
    tempRepos.push(repo);
    runGit(repo, ["init", "-q"]);
    runGit(repo, ["config", "core.autocrlf", "false"]);
    const paths = [
      "a with spaces.txt",
      "b missing.txt",
      "c\nnewline.txt",
      "d\ttab.txt",
      ...Array.from({ length: 260 }, (_, i) => `é-${i}.txt`),
    ];
    const contents = (path: string, change: string) =>
      [`前 ${path}`, "1", "2", "3", change, "4", "5", "6", "tail"].join("\r\n");
    for (const path of paths) writeFileSync(join(repo, path), contents(path, "old"));
    runGit(repo, ["add", "."]);
    for (const path of paths) writeFileSync(join(repo, path), contents(path, "new"));
    const raw = getRawDiff(repo, []);
    runGit(repo, ["rm", "--cached", "-f", "b missing.txt"]);
    // Check the fast path directly. A broken batch reader would otherwise
    // pass the session assertions below by falling back to git show.
    const requests = processPatch(raw)
      .files.slice(-2)
      .map((file) => ({
        path: file.name,
        objectId: file.prevObjectId!,
      }));
    const batch = readIndexBatch(repo, requests);
    expect(batch.size).toBe(2);
    for (const { path } of requests) expect(batch.get(path)).toBe(contents(path, "old"));
    const session = buildDiffSessionFromRawDiff(repo, repo, [], raw);
    expect(session.files).toHaveLength(paths.length);
    for (const path of paths) {
      const diff = session.fileDiffs.get(path);
      if (path === "b missing.txt") {
        expect(diff?.isPartial).toBe(true);
        continue;
      }
      expect(diff?.deletionLines.join("")).toBe(contents(path, "old"));
      expect(diff?.additionLines.join("")).toBe(contents(path, "new"));
    }
  });

  test("keeps partial metadata when worktree hydration inputs disappear", () => {
    const repo = mkdtempSync(join(tmpdir(), "diffdeck-missing-hydration-"));
    tempRepos.push(repo);
    runGit(repo, ["init", "-q", "-b", "main"]);
    const logs: string[] = [];
    const rawDiff = [
      "diff --git a/missing-index.txt b/missing-index.txt",
      "index 1111111..2222222 100644",
      "--- a/missing-index.txt",
      "+++ b/missing-index.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/missing-worktree.txt b/missing-worktree.txt",
      "new file mode 100644",
      "index 0000000..3333333",
      "--- /dev/null",
      "+++ b/missing-worktree.txt",
      "@@ -0,0 +1 @@",
      "+new",
      "",
    ].join("\n");

    const session = buildDiffSessionFromRawDiff(repo, repo, [], rawDiff, {
      debug: true,
      log: (message) => logs.push(message),
    });
    expect(session.files.map((file) => file.path)).toEqual([
      "missing-index.txt",
      "missing-worktree.txt",
    ]);
    expect(logs.some((line) => line.includes("readIndexFile returned null"))).toBe(true);
    expect(logs.some((line) => line.includes("readWorktreeFile returned null"))).toBe(true);
  });
});
