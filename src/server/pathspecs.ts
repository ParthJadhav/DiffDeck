import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";

/** The options and revisions of a `git diff` command, without its paths. */
export function optionsOf(diffArgs: readonly string[]): readonly string[] {
  const separator = diffArgs.indexOf("--");
  return separator === -1 ? diffArgs : diffArgs.slice(0, separator);
}

/** The reviewer's options, comparing with HEAD instead of the unmerged index. */
export function headDiffArgs(diffArgs: readonly string[]): string[] {
  return [
    ...optionsOf(diffArgs).filter((option) => !/^(?:--ours|--theirs|--base|-[0-3])$/.test(option)),
    "HEAD",
  ];
}

/**
 * Git resolves pathspecs from the folder it runs in, while DiffDeck reads,
 * writes and stores files relative to the repository root. Rewriting the
 * reviewer's pathspecs once lets every later step run from the root.
 */
export function rootDiffArgs(
  repoRoot: string,
  currentDirectory: string,
  diffArgs: readonly string[],
): string[] {
  const folder = relative(repoRoot, currentDirectory).split(sep).join("/");
  if (folder === "" || folder.startsWith("..")) return [...diffArgs];

  const separator = diffArgs.indexOf("--");
  // Without "--", the first argument that names a file rather than a revision starts the paths.
  const firstPath =
    separator === -1
      ? diffArgs.findIndex(
          (argument) =>
            !argument.startsWith("-") &&
            existsSync(join(currentDirectory, argument)) &&
            !isRevision(repoRoot, argument),
        )
      : separator + 1;
  if (firstPath === -1) return [...diffArgs];
  const options = diffArgs.slice(0, separator === -1 ? firstPath : separator);
  const pathspecs = diffArgs.slice(firstPath);
  return [...options, "--", ...pathspecs.map((pathspec) => rootPathspec(folder, pathspec))];
}

function isRevision(repoRoot: string, argument: string): boolean {
  return (
    spawnSync("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", argument]).status === 0
  );
}

/** Handles `:(exclude)a`, `:!a`, `:/a` and plain paths; see "pathspec" in gitglossary(7). */
function rootPathspec(folder: string, pathspec: string): string {
  const long = /^:\(([^)]*)\)(.*)$/s.exec(pathspec);
  const short = long == null ? /^:([!^/]*):?(.*)$/s.exec(pathspec) : null;
  const magic =
    long != null
      ? long[1]!.split(",").filter((word) => word !== "")
      : [...(short?.[1] ?? "")].map((symbol) => (symbol === "/" ? "top" : "exclude"));
  const path = long?.[2] ?? short?.[2] ?? pathspec;
  if (pathspec === ":" || magic.includes("top") || isAbsolute(path)) return pathspec;

  const target = posix.join(folder, path);
  // The folder's own name is never a pattern, even when it is app/[id].
  if (/[*?[\\]/.test(folder)) {
    const prefix = `${folder}/`;
    let literal = 0;
    while (literal < prefix.length && prefix[literal] === target[literal]) literal += 1;
    magic.push(`prefix:${literal}`);
  }
  return magic.length === 0 ? target : `:(${magic.join(",")})${target}`;
}
