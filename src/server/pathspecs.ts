import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";

/** The options and revisions of a `git diff` command, without its paths. */
export function optionsOf(diffArgs: readonly string[]): readonly string[] {
  const separator = diffArgs.indexOf("--");
  return separator === -1 ? diffArgs : diffArgs.slice(0, separator);
}

/** Options whose value may be the next argument, as in "-S text". */
const VALUE_OPTIONS = new Set(
  (
    "-S -G -O -l -I --diff-algorithm --diff-filter --anchored --output --inter-hunk-context " +
    "--word-diff-regex --ignore-matching-lines --src-prefix --dst-prefix --line-prefix " +
    "--find-object --rotate-to --skip-to --stat-width --stat-name-width --stat-count " +
    "--stat-graph-width --ws-error-highlight --max-depth --color-moved-ws " +
    "--output-indicator-new --output-indicator-old --output-indicator-context"
  ).split(" "),
);

export function isOptionValue(diffArgs: readonly string[], index: number): boolean {
  return (
    index > 0 && VALUE_OPTIONS.has(diffArgs[index - 1]!) && !isOptionValue(diffArgs, index - 1)
  );
}

export function hasOption(diffArgs: readonly string[], name: string): boolean {
  const options = optionsOf(diffArgs);
  return options.some((option, index) => option === name && !isOptionValue(options, index));
}

/** Whether these arguments name a revision, such as main or HEAD~2..HEAD. */
export function hasRevision(diffArgs: readonly string[]): boolean {
  return revisionsOf(diffArgs).length > 0;
}

function revisionsOf(diffArgs: readonly string[]): string[] {
  const options = optionsOf(diffArgs);
  return options.filter(
    (option, index) => !option.startsWith("-") && !isOptionValue(options, index),
  );
}

/** Whether the new side is the working tree, rather than the index or a commit. */
export function readsWorkingTree(diffArgs: readonly string[]): boolean {
  if (hasOption(diffArgs, "--cached") || hasOption(diffArgs, "--staged")) return false;
  const [revision, ...others] = revisionsOf(diffArgs);
  if (others.length > 0) return false;
  // One argument can still name two commits: main..feature, HEAD^! or HEAD^-1.
  return revision == null || !/\.\.|\^!$|\^-\d*$/.test(revision);
}

/** Git adds filters up, so a later --diff-filter cannot narrow an earlier one. */
export function withoutDiffFilter(options: readonly string[]): string[] {
  return options.filter((option, index) =>
    isOptionValue(options, index)
      ? options[index - 1] !== "--diff-filter"
      : option !== "--diff-filter" && !option.startsWith("--diff-filter="),
  );
}

/** The reviewer's options, comparing with HEAD instead of the unmerged index. */
export function headDiffArgs(diffArgs: readonly string[]): string[] {
  const options = optionsOf(diffArgs).filter(
    (option, index, all) =>
      isOptionValue(all, index) || !/^(?:--ours|--theirs|--base|-[0-3])$/.test(option),
  );
  return [...options, "HEAD"];
}

/**
 * Git resolves pathspecs from the folder it runs in, while DiffDeck reads,
 * writes and stores files relative to the repository root. Rewriting the
 * reviewer's pathspecs once lets every later step run from the root. The paths
 * always end up behind "--", so later steps can tell them from revisions.
 */
export function rootDiffArgs(
  repoRoot: string,
  currentDirectory: string,
  diffArgs: readonly string[],
): string[] {
  const folder = relative(repoRoot, currentDirectory).split(sep).join("/");
  if (folder.startsWith("..")) return [...diffArgs];

  const separator = diffArgs.indexOf("--");
  // Without "--", the first argument that names a file rather than a revision starts the paths.
  const firstPath =
    separator === -1
      ? diffArgs.findIndex(
          (argument, index) =>
            !argument.startsWith("-") &&
            !isOptionValue(diffArgs, index) &&
            (existsSync(join(currentDirectory, argument)) || /^:|[*?[]/.test(argument)) &&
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
  // The folder's own name is never a pattern, even when it is app/[id], and keeps its case.
  if (/[*?[\\]/.test(folder) || magic.includes("icase")) {
    const literal = Buffer.byteLength(survivingFolder(folder, path));
    if (literal > 0) magic.push(`prefix:${Math.min(literal, Buffer.byteLength(target))}`);
  }
  return magic.length === 0 ? target : `:(${magic.join(",")})${target}`;
}

/** The leading part of the folder that "../" in the path does not climb out of. */
function survivingFolder(folder: string, path: string): string {
  const parts = folder.split("/");
  let depth = parts.length;
  let lowest = depth;
  for (const part of path.split("/")) {
    if (part === "..") depth -= 1;
    else if (part !== "" && part !== ".") depth += 1;
    lowest = Math.min(lowest, depth);
  }
  return parts
    .slice(0, Math.max(lowest, 0))
    .map((part) => `${part}/`)
    .join("");
}
