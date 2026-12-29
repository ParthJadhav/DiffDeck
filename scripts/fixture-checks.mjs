import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createFixtureRepository } from "./fixture-factory.mjs";

function git(repo, ...args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

// Check Git's view before passing the same disposable repository to the built adapter.
export function verifyFixture(profile, checkAdapter) {
  const fixture = createFixtureRepository(profile);
  try {
    checks[profile](fixture);
    return checkAdapter?.(fixture);
  } finally {
    fixture.cleanup();
  }
}

const checks = {
  unborn({ repo }) {
    if (git(repo, "status", "--porcelain").length !== 0)
      throw new Error("Unborn fixture is dirty.");
  },
  empty({ repo }) {
    if (git(repo, "diff", "HEAD").length !== 0) throw new Error("Empty fixture has a diff.");
  },
  review({ repo }) {
    if (git(repo, "diff").length === 0 || git(repo, "diff", "--cached").length === 0) {
      throw new Error("Review fixture must contain mixed staged and worktree changes.");
    }
  },
  conflict({ repo }) {
    if (git(repo, "diff", "--diff-filter=U", "--name-only").trim() !== "conflict.txt") {
      throw new Error("Conflict fixture has no unresolved path.");
    }
  },
  edge({ repo, tools }) {
    const status = git(repo, "status", "--porcelain=v1", "-z");
    if (
      !status.includes("unicode/こんにちは-💥.txt") ||
      !status.includes("line\nwith-newline.txt")
    ) {
      throw new Error("Edge fixture lost unusual paths.");
    }
    if (!Object.values(tools).every((path) => existsSync(path))) {
      throw new Error("Edge fixture is missing executable adapters.");
    }
  },
  "huge-count"({ repo }) {
    const paths = git(repo, "status", "--porcelain=v1", "-z").split("\0").filter(Boolean);
    if (paths.length !== 23_000)
      throw new Error(`Expected 23,000 paths, received ${paths.length}.`);
  },
};
