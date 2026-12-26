import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unwrapProse } from "../src/client/lib/strings.js";
import { commitRange, listCommits } from "../src/server/commits.js";

const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

function createHistory(): string {
  const repo = mkdtempSync(join(tmpdir(), "diffdeck-commits-"));
  repos.push(repo);
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  const commit = (file: string, ...message: string[]) => {
    writeFileSync(join(repo, file), `${message[0]}\n`);
    git("add", "-A");
    git("commit", "-q", ...message.flatMap((paragraph) => ["-m", paragraph]));
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test Author");
  commit("base.txt", "baseline");
  git("checkout", "-q", "-b", "feature");
  commit("a.txt", "Add retry budget", "Retries were unbounded.\n\nCap them at three.");
  commit("b.txt", "Document the budget");
  return repo;
}

describe("commit range", () => {
  test("maps revision arguments onto the commits a diff covers", () => {
    expect(commitRange(["main...feature"])).toEqual({ from: "main", to: "feature" });
    expect(commitRange(["main.."])).toEqual({ from: "main", to: "HEAD" });
    expect(commitRange(["HEAD~2", "HEAD", "--", "src"])).toEqual({ from: "HEAD~2", to: "HEAD" });
    expect(commitRange(["--cached", "main"])).toEqual({ from: "main", to: "HEAD" });
  });

  test("declines working-tree, reversed, and unusual invocations", () => {
    for (const args of [[], ["--cached"], ["--", "main"], ["-R", "main"], ["a", "b", "c"]]) {
      expect(commitRange(args)).toBeNull();
    }
  });
});

describe("commits under review", () => {
  test("lists the range oldest first with each full message", () => {
    const commits = listCommits(createHistory(), ["main...feature"]);
    expect(commits.map((commit) => commit.subject)).toEqual([
      "Add retry budget",
      "Document the budget",
    ]);
    expect(commits[0].body).toBe("Retries were unbounded.\n\nCap them at three.");
    expect(commits[0].author).toBe("Test Author");
    expect(commits[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(Number.isNaN(Date.parse(commits[0].date))).toBe(false);
    expect(commits[1].body).toBe("");
  });

  test("reflows hard-wrapped prose but keeps lists and paragraphs", () => {
    expect(unwrapProse("x".repeat(80_000))).toHaveLength(80_000);
    const wrapped = `${"word ".repeat(12)}wrapped\nhere.\n\n- item ${"x".repeat(60)}\n- next\nShort\nline`;
    expect(unwrapProse(wrapped)).toBe(wrapped.replace("wrapped\nhere", "wrapped here"));
  });

  test("narrows to pathspecs and skips empty or unresolved ranges", () => {
    const repo = createHistory();
    expect(listCommits(repo, ["main", "feature", "--", "b.txt"])).toHaveLength(1);
    expect(listCommits(repo, ["HEAD", "--", "b.txt"])).toEqual([]);
    expect(listCommits(repo, ["feature..feature"])).toEqual([]);
    expect(listCommits(repo, [])).toEqual([]);
    expect(listCommits(repo, ["missing-branch"])).toEqual([]);
    expect(listCommits(tmpdir(), ["main...feature"])).toEqual([]);
  });
});
