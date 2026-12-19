import { spawnSync } from "node:child_process";
import { COMMIT_LIMIT, type DiffCommit } from "./protocol.js";

/**
 * The commit range a `git diff` invocation covers, or null when it compares
 * only the working tree or index (nothing has been committed to explain) or
 * when the arguments are too unusual to map onto a range without guessing.
 */
export function commitRange(diffArgs: readonly string[]): { from: string; to: string } | null {
  const separator = diffArgs.indexOf("--");
  const options = separator === -1 ? diffArgs : diffArgs.slice(0, separator);
  if (options.some((arg) => arg === "-R" || arg === "--reverse" || arg === "--no-index")) {
    return null;
  }
  const revisions = options.filter((arg) => !arg.startsWith("-"));
  if (revisions.length === 2) return { from: revisions[0], to: revisions[1] };
  if (revisions.length !== 1) return null;
  const dots = revisions[0].includes("...") ? "..." : "..";
  if (!revisions[0].includes(dots)) return { from: revisions[0], to: "HEAD" };
  const [from, to, ...extra] = revisions[0].split(dots);
  return extra.length > 0 ? null : { from: from || "HEAD", to: to || "HEAD" };
}

/**
 * The commits under review, oldest first so the messages read as the author
 * wrote them. Anything Git cannot resolve yields an empty list: commit context
 * is an aid to orientation and must never block the diff itself.
 */
export function listCommits(repoRoot: string, diffArgs: readonly string[]): DiffCommit[] {
  const range = commitRange(diffArgs);
  if (range == null) return [];
  const git = (args: string[]) =>
    spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  for (const revision of [range.from, range.to]) {
    if (git(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]).status !== 0) return [];
  }
  const separator = diffArgs.indexOf("--");
  const log = git([
    "log",
    "--reverse",
    `--max-count=${COMMIT_LIMIT}`,
    "--format=%H%x1f%an%x1f%aI%x1f%s%x1f%b%x1e",
    `${range.from}..${range.to}`,
    ...(separator === -1 ? [] : diffArgs.slice(separator)),
  ]);
  if (log.status !== 0) return [];
  return log.stdout
    .split("\x1e")
    .map((record) => record.replace(/^\n/, "").split("\x1f"))
    .filter((fields) => fields.length === 5)
    .map(([sha, author, date, subject, body]) => ({
      sha,
      author,
      date,
      subject,
      body: body.trim(),
    }));
}
