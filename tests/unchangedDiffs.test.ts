import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepUnchangedDiffs } from "../src/client/lib/unchangedDiffs.js";
import { buildDiffSession } from "../src/server/git.js";

const tempRepos: string[] = [];

afterEach(() => {
  for (const repo of tempRepos.splice(0)) rmSync(repo, { force: true, recursive: true });
});

function git(repo: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", input }).trim();
}

function createRepo(files: Record<string, string>): string {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-unchanged-"));
  tempRepos.push(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "core.fileMode", "true"]);
  for (const [path, contents] of Object.entries(files)) writeFileSync(join(repo, path), contents);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "initial"]);
  return repo;
}

/** Replace what the index holds for a path without touching the working copy. */
function setIndexContents(repo: string, path: string, contents: string) {
  const blob = git(repo, ["hash-object", "-w", "--stdin"], contents);
  git(repo, ["update-index", "--cacheinfo", `100644,${blob},${path}`]);
}

const session = (repo: string, diffArgs: string[] = []) => buildDiffSession(repo, repo, diffArgs);
const keptPaths = (...args: Parameters<typeof keepUnchangedDiffs>) => [
  ...keepUnchangedDiffs(...args).keys(),
];

describe("keepUnchangedDiffs", () => {
  test("keeps unchanged files and drops edited and removed ones", () => {
    const repo = createRepo({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    for (const path of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(repo, path), "changed\n");
    const { fileDiffs } = session(repo);
    expect(keptPaths(fileDiffs, session(repo))).toEqual(["a.txt", "b.txt", "c.txt"]);

    writeFileSync(join(repo, "b.txt"), "changed again\n");
    git(repo, ["add", "c.txt"]);
    const kept = keepUnchangedDiffs(fileDiffs, session(repo));
    expect([...kept.keys()]).toEqual(["a.txt"]);
    expect(kept.get("a.txt")).toBe(fileDiffs.get("a.txt")!);
  });

  test("drops a mode-only change, whose key can outlive its contents", () => {
    const repo = createRepo({ "run.sh": "one\n" });
    chmodSync(join(repo, "run.sh"), 0o755);
    const before = session(repo);
    setIndexContents(repo, "run.sh", "two\n");
    writeFileSync(join(repo, "run.sh"), "two\n");
    const after = session(repo);

    expect(after.files[0]!.diffId).toBe(before.files[0]!.diffId);
    expect(after.fileDiffs.get("run.sh")!.additionLines).not.toEqual(
      before.fileDiffs.get("run.sh")!.additionLines,
    );
    expect(keptPaths(before.fileDiffs, after)).toEqual([]);
  });

  test("drops a pure rename, whose key can outlive its contents", () => {
    const repo = createRepo({ "old.txt": "one\n" });
    renameSync(join(repo, "old.txt"), join(repo, "new.txt"));
    git(repo, ["add", "-N", "new.txt"]);
    const before = session(repo);
    expect(before.files[0]!.changeType).toBe("rename-pure");
    setIndexContents(repo, "old.txt", "two\n");
    writeFileSync(join(repo, "new.txt"), "two\n");
    const after = session(repo);

    expect(after.files[0]!.diffId).toBe(before.files[0]!.diffId);
    expect(after.fileDiffs.get("new.txt")!.additionLines).not.toEqual(
      before.fileDiffs.get("new.txt")!.additionLines,
    );
    expect(keptPaths(before.fileDiffs, after)).toEqual([]);
  });

  test("keeps a type change until either side changes", () => {
    const repo = createRepo({ "a.txt": "a\n", "b.txt": "b\n", link: "file\n" });
    unlinkSync(join(repo, "link"));
    symlinkSync("a.txt", join(repo, "link"));
    const { fileDiffs } = session(repo);
    expect(keptPaths(fileDiffs, session(repo))).toEqual(["link"]);

    setIndexContents(repo, "link", "other file\n");
    expect(keptPaths(fileDiffs, session(repo))).toEqual([]);

    setIndexContents(repo, "link", "file\n");
    expect(keptPaths(fileDiffs, session(repo))).toEqual(["link"]);
    unlinkSync(join(repo, "link"));
    symlinkSync("b.txt", join(repo, "link"));
    expect(keptPaths(fileDiffs, session(repo))).toEqual([]);
  });

  test("drops a partial diff only where the server tries to add full contents", () => {
    const repo = createRepo({ "a.txt": "a\n" });
    writeFileSync(join(repo, "a.txt"), "changed\n");
    const worktree = session(repo);
    const diff = worktree.fileDiffs.get("a.txt")!;
    expect(diff.isPartial).toBe(false);
    expect(keptPaths(new Map([["a.txt", { ...diff, isPartial: true }]]), worktree)).toEqual([]);

    const head = session(repo, ["HEAD"]);
    expect(head.fileDiffs.get("a.txt")!.isPartial).toBe(true);
    expect(keptPaths(head.fileDiffs, head)).toEqual(["a.txt"]);
  });
});
