import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { FileDiffMetadata } from "@pierre/diffs";
import { getFileDiff, LITERAL_PATHS } from "./git.js";
import {
  imageMimeType,
  type DiffWhitespaceMode,
  type ImageSideName,
  type WriteAction,
} from "./protocol.js";
import { hasOption, headDiffArgs, isOptionValue, optionsOf } from "./pathspecs.js";
import type { DiffSession } from "./types.js";

type WriteDiffMode = "worktree" | "cached" | "readonly";
type ActionResult = { ok: true } | { ok: false; error: string };

export function resolveAuthorizedPath(repoRoot: string, path: string): string | null {
  const root = resolve(repoRoot);
  const target = resolve(root, path);
  if (!isWithinRoot(root, target)) return null;
  if (!existsSync(target)) return target;

  try {
    return isWithinRoot(realpathSync(root), realpathSync(target)) ? target : null;
  } catch {
    return null;
  }
}

function isWithinRoot(root: string, target: string): boolean {
  const pathFromRoot = relative(root, target);
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot));
}

export function getAvailableWriteActions(diffArgs: readonly string[]): WriteAction[] {
  const mode = getWriteDiffMode(diffArgs);
  if (mode === "worktree") return ["stage", "revert"];
  if (mode === "cached") return ["unstage", "revert"];
  return [];
}

// Only scan flags that take no value. In -pRU0, R reverses the diff, but
// in -pSR it is search text, and in -pS -U0 the next argument is search text.
const SHORT_WRITE_FLAGS = /^-[puzsRabwdWD0123]+/;

function writeOptions(diffArgs: readonly string[]): string[] {
  return optionsOf(diffArgs).map((arg) => {
    const flags = SHORT_WRITE_FLAGS.exec(arg)?.[0];
    if (!flags) return arg;
    if (flags.includes("R")) return "-R";
    return "-" + arg.slice(flags.length);
  });
}

function getWriteDiffMode(diffArgs: readonly string[]): WriteDiffMode {
  const diffOptions = writeOptions(diffArgs);
  const positional = diffOptions.filter((argument) => !argument.startsWith("-"));
  // A stripped directory prefix can make a displayed path name another file at the root.
  let relativePrefix = false;
  for (const [index, argument] of diffOptions.entries()) {
    if (isOptionValue(diffOptions, index)) continue;
    if (argument.startsWith("--relative=")) relativePrefix = argument !== "--relative=";
    if (argument === "--no-relative") relativePrefix = false;
    if (
      argument === "-R" ||
      argument === "--reverse" ||
      argument === "--no-index" ||
      argument === "--merge-base" ||
      argument === "--output" ||
      argument.startsWith("--output=")
    ) {
      return "readonly";
    }
  }
  if (positional.length > 0 || relativePrefix) return "readonly";
  return hasOption(diffOptions, "--cached") || hasOption(diffOptions, "--staged")
    ? "cached"
    : "worktree";
}

function usesZeroContext(diffArgs: readonly string[]): boolean {
  // Git reads GIT_DIFF_OPTS after command-line options and uses lowercase -u here.
  const override = /^(?:--unified=|-u)(.*)/.exec(process.env.GIT_DIFF_OPTS ?? "");
  if (override) return override[1] === "" || Number.parseInt(override[1]!, 10) === 0;

  let zeroContext = false;
  const options = writeOptions(diffArgs);
  for (const [index, option] of options.entries()) {
    if (isOptionValue(options, index)) continue;
    const match = /^(?:-U|--unified=)\s*[+-]?(\d+)$/.exec(option);
    if (match) zeroContext = Number(match[1]) === 0;
  }
  return zeroContext;
}

export function applyWriteAction(
  session: DiffSession,
  whitespaceMode: DiffWhitespaceMode,
  action: WriteAction,
  path: string,
  hunkIndex: unknown,
): ActionResult {
  const mode = getWriteDiffMode(session.diffArgs);
  if (!getAvailableWriteActions(session.diffArgs).includes(action)) {
    return {
      ok: false,
      error:
        mode === "readonly"
          ? "Write actions are unavailable for commit and range diffs."
          : `${capitalize(action)} is unavailable in ${mode === "cached" ? "a cached" : "a working-tree"} review.`,
    };
  }

  if (
    hunkIndex !== undefined &&
    (typeof hunkIndex !== "number" || !Number.isInteger(hunkIndex) || hunkIndex < 0)
  ) {
    return { ok: false, error: "The requested hunk index is invalid." };
  }

  const summary = session.files.find((file) => file.path === path);
  if (typeof hunkIndex === "number") {
    const zeroContext = usesZeroContext(session.diffArgs);
    let patch: Buffer | null;
    try {
      if (mode === "cached" && action === "revert") {
        // apply --index recreates a missing working copy, undoing an unstaged deletion.
        const changed = findUnstagedChange(session.repoRoot, [path]);
        if (changed) return unstagedChangeError(changed);
        // Refresh Git's stat cache if the user restored the staged bytes before retrying.
        const diff = spawnSync(
          "git",
          ["-C", session.repoRoot, LITERAL_PATHS, "diff", "--quiet", "--", path],
          { encoding: "utf8" },
        );
        if (diff.status === 1) return unstagedChangeError(path);
        if (diff.status !== 0) {
          return { ok: false, error: diff.stderr || "Unable to check for unstaged changes." };
        }
      }
      patch = selectHunkPatch(
        session,
        path,
        whitespaceMode,
        hunkIndex,
        action !== "stage",
        zeroContext,
      );
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (patch == null) return { ok: false, error: "The requested hunk no longer exists." };
    const applyArgs = ["-C", session.repoRoot, "apply"];
    if (zeroContext) applyArgs.push("--unidiff-zero");
    if (mode === "worktree" && action === "stage") applyArgs.push("--cached");
    if (mode === "cached" && action === "unstage") applyArgs.push("--cached", "--reverse");
    if (mode === "cached" && action === "revert") applyArgs.push("--index", "--reverse");
    if (mode === "worktree" && action === "revert") applyArgs.push("--reverse");
    const applied = spawnSync("git", applyArgs, { input: patch, encoding: "utf8" });
    return applied.status === 0
      ? { ok: true }
      : { ok: false, error: applied.stderr || "Git rejected the selected hunk." };
  }
  // Renamed files occupy two index entries; acting on only the new path
  // would leave the old path's staged deletion dangling.
  const paths =
    summary?.prevPath != null && summary.prevPath !== path ? [path, summary.prevPath] : [path];
  if (mode === "cached" && action === "revert") {
    // The restore below overwrites the working copy, and a staged review never
    // showed its unstaged changes.
    let changed: string | undefined;
    try {
      changed = findUnstagedChange(session.repoRoot, paths);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (changed) return unstagedChangeError(changed);
  }
  const args =
    action === "stage"
      ? ["add", "--", ...paths]
      : action === "unstage"
        ? ["restore", "--staged", "--", ...paths]
        : mode === "cached"
          ? ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...paths]
          : ["restore", "--worktree", "--", path];
  const result = spawnSync("git", ["-C", session.repoRoot, LITERAL_PATHS, ...args], {
    encoding: "utf8",
  });
  return result.status === 0
    ? { ok: true }
    : { ok: false, error: result.stderr || `Unable to ${action} ${path}.` };
}

function unstagedChangeError(path: string): ActionResult {
  return {
    ok: false,
    error: `${path} has unstaged changes this review does not show. Nothing was reverted. Stage or discard them first.`,
  };
}

/** The first of these paths, if any, where reverting would lose unstaged work. */
function findUnstagedChange(repoRoot: string, paths: string[]): string | undefined {
  // Output stays in bytes: a tracked path need not be valid UTF-8.
  const git = (args: string[], indexFile?: string, input?: Buffer) => {
    const result = spawnSync("git", ["-C", repoRoot, ...args], {
      encoding: "buffer",
      env: indexFile == null ? process.env : { ...process.env, GIT_INDEX_FILE: indexFile },
      input,
      maxBuffer: Infinity,
    });
    if (result.status !== 0) {
      throw new Error(result.stderr?.toString() || "Unable to check for unstaged changes.");
    }
    return result.stdout;
  };
  const list = (options: string[], targets: string[], indexFile?: string) =>
    git([LITERAL_PATHS, "ls-files", ...options, "-z", "--", ...targets], indexFile)
      .toString()
      .split("\0")
      .filter(Boolean);

  const changed = list(["--modified", "--deleted"], paths)[0];
  if (changed != null) return changed;

  const entries = list(["-v"], paths).map((entry) => ({ tag: entry[0]!, path: entry.slice(2) }));
  for (const path of paths) {
    if (entries.some((entry) => entry.path === path)) continue;
    const renamedTo = paths.find((other) => other !== path);
    const occupant = findOccupant(repoRoot, path, renamedTo);
    if (occupant != null) return occupant;
  }

  // `--modified` trusts the assume-unchanged and skip-worktree flags, so flagged
  // files are checked again against a temporary index without the flags.
  const flagged = entries
    // `-v` tags skip-worktree entries "S" and lowercases assume-unchanged ones.
    .filter(({ tag }) => /[a-zS]/.test(tag))
    // A sparse checkout leaves skip-worktree files out of the working copy.
    .filter(({ tag, path }) => !/s/i.test(tag) || statOnDisk(repoRoot, path) != null)
    .map(({ path }) => path);
  if (flagged.length === 0) return undefined;

  // The restore itself needs the index's directory to be writable; the system
  // temporary directory may not be.
  const realIndex = git(["rev-parse", "--git-path", "index"])
    .toString()
    .replace(/\r?\n$/, "");
  const tempDirectory = mkdtempSync(join(dirname(resolve(repoRoot, realIndex)), "diffdeck-index-"));
  try {
    const indexFile = join(tempDirectory, "index");
    const staged = git(["ls-files", "--stage", "-z"]);
    git(["update-index", "-z", "--index-info"], indexFile, staged);
    return list(["--modified", "--deleted"], flagged, indexFile)[0];
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * What restoring a path missing from the index would overwrite: whatever the disk has
 * under that name, or a file standing where one of its folders was. The renamed file
 * itself does not count; a rename that only changes capitalization can leave it there.
 */
function findOccupant(repoRoot: string, path: string, renamedTo?: string): string | undefined {
  for (let target = path; target !== "."; target = dirname(target)) {
    const found = statOnDisk(repoRoot, target);
    if (found == null) continue;
    if (target !== path && found.isDirectory()) return undefined;
    const renamed = renamedTo == null ? undefined : statOnDisk(repoRoot, renamedTo);
    return found.dev === renamed?.dev && found.ino === renamed?.ino ? undefined : target;
  }
  return undefined;
}

function statOnDisk(repoRoot: string, path: string) {
  try {
    return lstatSync(resolve(repoRoot, path), { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]!.toUpperCase()}${value.slice(1)}`;
}

type ParsedPatch = {
  header: string[];
  hunks: Array<{
    lines: string[];
    oldStart: number;
    oldEnd: number;
    oldCount: number;
    newStart: number;
    newCount: number;
  }>;
};

// Lines keep their "\r": a CRLF file's patch must carry it for `git apply`
// to match context and to write the added lines byte for byte.
function parsePatch(diff: string): ParsedPatch {
  if (/^diff --(?:cc|combined) /m.test(diff)) {
    throw new Error("Git still lists this file as conflicted. Stage the whole file to resolve it.");
  }
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.filter((line) => line.startsWith("diff --git ")).length > 1) {
    throw new Error("The selected hunk could not be isolated to a single file.");
  }
  const firstHunk = lines.findIndex((line) => line.startsWith("@@"));
  if (firstHunk === -1) return { header: lines, hunks: [] };
  const hunks: ParsedPatch["hunks"] = [];
  for (let index = firstHunk; index < lines.length; index += 1) {
    const match = lines[index]!.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (match != null) {
      const oldStart = Number(match[1]);
      const oldCount = match[2] == null ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newCount = match[4] == null ? 1 : Number(match[4]);
      const oldEnd = oldStart + Math.max(oldCount, 1);
      hunks.push({ lines: [], oldStart, oldEnd, oldCount, newStart, newCount });
    }
    // A function heading after @@ is descriptive and can differ under textconv.
    hunks.at(-1)!.lines.push(match?.[0] ?? lines[index]!);
  }
  return { header: lines.slice(0, firstHunk), hunks };
}

/**
 * `git apply --reverse` also reverses a rename, copy or mode change named in
 * the header, so undoing one hunk needs a header with the current path on both
 * sides. The path comes from Git's own "+++" line, which keeps its quoting and
 * the tab Git adds after a name containing a space.
 */
function contentOnlyHeader(header: string[]): string[] {
  const newSide = header.find((line) => line.startsWith("+++ "))?.slice("+++ ".length);
  if (newSide == null || newSide === "/dev/null" || header.includes("--- /dev/null")) return header;
  const oldSide = newSide.replace(/^("?)b\//, "$1a/");
  return header
    .filter((line) => !/^(?:old mode|new mode|(?:dis)?similarity index|rename|copy) /.test(line))
    .map((line) => {
      if (line.startsWith("diff --git ")) {
        return `diff --git ${oldSide.replace(/\t$/, "")} ${newSide.replace(/\t$/, "")}`;
      }
      return line.startsWith("--- ") ? `--- ${oldSide}` : line;
    });
}

/** One side of a hunk, with line endings; `omit` marks the other side's lines. */
function hunkSide(hunk: ParsedPatch["hunks"][number], omit: "+" | "-"): string[] {
  const side: string[] = [];
  let shown = false;
  for (const line of hunk.lines.slice(1)) {
    if (line.startsWith("\\")) {
      // "\ No newline at end of file" describes the line above it.
      if (shown) side.push(side.pop()!.slice(0, -1));
      continue;
    }
    shown = !line.startsWith(omit);
    if (shown) side.push(`${line.slice(1)}\n`);
  }
  return side;
}

/**
 * Whether a hunk states exactly what the file held before and after at the lines it
 * names. Options such as -w can show a line as context that differs between the sides,
 * and without context Git would then apply the hunk to a similar block elsewhere.
 * Comparing contents accepts any diff algorithm or function context.
 */
function matchesContents(
  session: DiffSession,
  path: string,
  header: string[],
  hunk: ParsedPatch["hunks"][number],
): boolean {
  // The old side comes from Git's own id, since a rename or copy has another path there.
  const oldId = header.join("\n").match(/^index ([0-9a-f]+)\.\./m)?.[1];
  if (oldId == null) return false;
  let oldText = "";
  if (!/^0+$/.test(oldId)) {
    const blob = spawnSync("git", ["-C", session.repoRoot, "cat-file", "blob", oldId], {
      encoding: "latin1",
      maxBuffer: Infinity,
    });
    if (blob.status !== 0) return false;
    oldText = blob.stdout;
  }
  // The new side may exist only on disk, where line endings can differ from what Git
  // compares. A diff with the whole file as context shows it after that conversion.
  const wholeOptions = ["--text", "--no-textconv"];
  if (getWriteDiffMode(session.diffArgs) === "cached") wholeOptions.push("--cached");
  const whole = parsePatch(
    getFileDiff(session.repoRoot, wholeOptions, path, "normal", "latin1", {
      ...process.env,
      GIT_DIFF_OPTS: "--unified=1000000000",
    }),
  ).hunks[0];
  if (whole == null) return false;

  const holds = (lines: string[], start: number, count: number, side: string[]) =>
    side.length === count && lines.slice(start - 1, start - 1 + count).join("") === side.join("");
  return (
    holds(oldText.split(/(?<=\n)/), hunk.oldStart, hunk.oldCount, hunkSide(hunk, "+")) &&
    holds(hunkSide(whole, "-"), hunk.newStart, hunk.newCount, hunkSide(hunk, "-"))
  );
}

/**
 * The patch for the hunk the reviewer clicked. The client counts hunks on the
 * diff it displays, which may ignore whitespace; that filtered diff cannot be
 * applied when its context hides a whitespace change. So the hunk is located
 * on the displayed diff and the patch is taken from the exact diff's hunks
 * covering the same original lines.
 */
function selectHunkPatch(
  session: DiffSession,
  path: string,
  whitespaceMode: DiffWhitespaceMode,
  hunkIndex: number,
  reverse: boolean,
  zeroContext: boolean,
): Buffer | null {
  // A renamed file's hunks only exist when both sides are in the pathspec;
  // with the new path alone git reports a whole-file addition.
  const prevPath = session.files.find((file) => file.path === path)?.prevPath;
  const paths = prevPath != null && prevPath !== path ? [prevPath, path] : [path];
  // Patch syntax is ASCII. Map each byte to one character so even non-UTF-8
  // content round-trips unchanged when we encode the selected patch below.
  // git apply strips one path component, regardless of the review's display prefixes.
  const options = [...optionsOf(session.diffArgs), "--src-prefix=a/", "--dst-prefix=b/"];
  // Text conversion changes line numbers, which are all that places a zero-context hunk.
  const exactOptions = zeroContext ? [...options, "--no-textconv"] : options;
  const exact = parsePatch(getFileDiff(session.repoRoot, exactOptions, paths, "normal", "latin1"));
  const displayed =
    whitespaceMode === "normal" && !zeroContext
      ? exact
      : parsePatch(getFileDiff(session.repoRoot, options, paths, whitespaceMode, "latin1"));
  const target = displayed.hunks[hunkIndex];
  if (target == null) return null;
  const header = reverse
    ? contentOnlyHeader(exact.header)
    : exact.header.filter((line) => !/^(?:old|new) mode /.test(line));
  const patchOf = (hunks: ParsedPatch["hunks"]) =>
    Buffer.from(`${[...header, ...hunks.flatMap((hunk) => hunk.lines)].join("\n")}\n`, "latin1");
  if (zeroContext) {
    const selected = target.lines.join("\n");
    if (
      !exact.hunks.some((hunk) => hunk.lines.join("\n") === selected) ||
      !matchesContents(session, path, exact.header, target)
    ) {
      throw new Error(
        "The selected hunk differs from the raw patch. Show all whitespace changes and review without diff filters or text conversion.",
      );
    }
    // Git looks for the hunk at its output line, which counts edits left out of this
    // patch. Name the line it changes instead; an empty range names the line before.
    const { oldStart, oldCount, newStart, newCount } = target;
    const line = reverse ? newStart + Number(newCount === 0) : oldStart + Number(oldCount === 0);
    target.lines[0] = target.lines[0]!.replace(
      reverse ? /-\d+/ : /\+\d+/,
      (sign) => sign[0]! + line,
    );
    return patchOf([target]);
  }
  if (displayed === exact) return patchOf([target]);
  const overlaps = (a: ParsedPatch["hunks"][number], b: ParsedPatch["hunks"][number]) =>
    a.oldStart < b.oldEnd && b.oldStart < a.oldEnd;
  const hunks = exact.hunks.filter((hunk) => overlaps(hunk, target));
  if (hunks.length === 0) return null;
  // Whitespace-only changes can merge two displayed hunks into one exact hunk;
  // applying it would also write the hunk the reviewer did not click.
  const others = displayed.hunks.filter((hunk) => hunk !== target);
  if (hunks.some((hunk) => others.some((other) => overlaps(hunk, other)))) {
    throw new Error(
      "This hunk shares lines with another hunk once whitespace changes are included. Show all whitespace changes to act on it.",
    );
  }
  return patchOf(hunks);
}

export function readImageSide(
  session: DiffSession,
  whitespaceMode: DiffWhitespaceMode,
  path: string,
  side: ImageSideName,
): Buffer | null {
  let diff: string;
  try {
    const diffArgs = session.headPaths.has(path)
      ? headDiffArgs(session.diffArgs)
      : session.diffArgs;
    // A shortened id could match another object once the new side is not stored.
    diff = getFileDiff(session.repoRoot, ["--full-index", ...diffArgs], path, whitespaceMode);
  } catch {
    return null;
  }

  const indexLine = diff.match(/^index\s+([0-9a-f]+)\.\.([0-9a-f]+)(?:\s|$)/im);
  const objectId = side === "old" ? indexLine?.[1] : indexLine?.[2];
  if (objectId == null) return null;

  if (!/^0+$/.test(objectId)) {
    const result = spawnSync("git", ["-C", session.repoRoot, "cat-file", "blob", objectId], {
      encoding: "buffer",
      maxBuffer: 20 * 1024 * 1024,
    });
    if (result.status === 0 && Buffer.isBuffer(result.stdout)) return result.stdout;
  }
  if (side === "old") return null;

  // New-side content may exist only in the worktree: Git prints a computed
  // object id that is not necessarily in the object database.
  const target = resolveAuthorizedPath(session.repoRoot, path);
  return target != null && existsSync(target) ? readFileSync(target) : null;
}

type ComparisonSides = { ok: true; before: Buffer; after: Buffer } | { ok: false; error: string };

/**
 * Both complete versions of a displayed file. Most reviews hold only the lines around
 * each change, so the versions come from the object ids Git printed for that diff.
 */
export function readComparisonSides(
  session: DiffSession,
  fileDiff: FileDiffMetadata,
): ComparisonSides {
  if (!fileDiff.isPartial) {
    return {
      ok: true,
      before: Buffer.from(fileDiff.deletionLines.join("")),
      after: Buffer.from(fileDiff.additionLines.join("")),
    };
  }
  const { name, prevName, prevObjectId, newObjectId, mode, prevMode } = fileDiff;
  // Git prints no ids when only the name or the file mode changed.
  if (prevObjectId == null || newObjectId == null) {
    return { ok: false, error: "This file has no content changes to compare." };
  }
  const before = readVersion(session, prevName ?? name, prevObjectId, prevMode ?? mode);
  const after = before && readVersion(session, name, newObjectId, mode);
  if (before == null || after == null) {
    return {
      ok: false,
      error:
        "Structural comparison is unavailable because the complete file could not be loaded. Refresh in case it changed, then try again.",
    };
  }
  return { ok: true, before, after };
}

function readVersion(
  session: DiffSession,
  path: string,
  objectId: string,
  mode: string | undefined,
): Buffer | null {
  if (/^0+$/.test(objectId)) return Buffer.alloc(0);
  const options = optionsOf(session.diffArgs);
  const conversion = options.filter(
    (option, index) => /^--(?:no-)?textconv$/.test(option) && !isOptionValue(options, index),
  );
  for (const folder of repositoryFolders(session.repoRoot, path)) {
    // Git never converts links, and does not pass --no-textconv on to submodules.
    const textconv = mode !== "120000" && (folder !== "." || conversion.at(-1) !== "--no-textconv");
    const root = join(session.repoRoot, folder);
    const contents = readObject(root, relative(folder, path), objectId, textconv);
    if (contents != null) return contents;
  }
  return null;
}

/**
 * Folders whose repository can hold a displayed file, innermost first. Files in a submodule
 * are stored there, unless they date from before the folder became a submodule.
 */
function repositoryFolders(repoRoot: string, path: string): string[] {
  const folders: string[] = [];
  for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) {
    if (
      existsSync(join(repoRoot, folder, ".git")) &&
      resolveAuthorizedPath(repoRoot, folder) != null
    ) {
      folders.push(folder);
    }
  }
  return [...folders, "."];
}

function readObject(
  repoRoot: string,
  path: string,
  objectId: string,
  textconv: boolean,
): Buffer | null {
  const git = (args: string[], input?: Buffer) =>
    spawnSync("git", ["-C", repoRoot, ...args], { input, maxBuffer: Infinity });
  const blob = git([
    "cat-file",
    ...(textconv ? ["--textconv", `--path=${path}`] : ["blob"]),
    objectId,
  ]);
  if (blob.status === 0) return blob.stdout;

  // Git computes an id for a working file without storing its contents. The file on
  // disk is that version only while it still has the same id.
  try {
    // Check the folder, not the file: a link is compared by its text, wherever it points.
    if (resolveAuthorizedPath(repoRoot, dirname(path)) == null) return null;
    const target = resolve(repoRoot, path);
    const stats = lstatSync(target);
    const isLink = stats.isSymbolicLink();
    if (!isLink && !stats.isFile()) return null;
    const contents = isLink ? readlinkSync(target, { encoding: "buffer" }) : readFileSync(target);
    // Try the exact bytes first: a diff keeps CRLF endings the indexed file already has,
    // while hash-object with a path always converts them.
    const hash = git(["hash-object", "--stdin"], contents);
    const isExact = hash.status === 0 && hash.stdout.toString().startsWith(objectId);
    const stored = isExact
      ? contents
      : isLink
        ? null
        : convertToStoredForm(repoRoot, path, contents, objectId);
    if (stored == null || !textconv) return stored;

    // Git converts only stored objects on request, so run the file's textconv command
    // the way git diff does: in a shell at the repository root, with the path added.
    const attribute = git(["check-attr", "-z", "diff", "--", path])
      .stdout.toString()
      .split("\0")[2];
    const driver = attribute === "unspecified" ? "default" : attribute;
    const command = git(["config", "--get", `diff.${driver}.textconv`])
      .stdout.toString()
      .trim();
    if (command === "") return stored;
    const converted = spawnSync("sh", ["-c", `${command} "$@"`, command, path], {
      cwd: repoRoot,
      maxBuffer: Infinity,
    });
    return converted.status === 0 ? converted.stdout : null;
  } catch {
    return null;
  }
}

/**
 * A working file as Git would store it, after clean filters, line ending and encoding
 * changes, or null when that is not the given object. A diff shows this form, so for a
 * Git LFS file it is the pointer. The object goes to a temporary folder because Git can
 * only print the result once it is written, and viewing must not add to the repository.
 */
function convertToStoredForm(
  repoRoot: string,
  path: string,
  contents: Buffer,
  objectId: string,
): Buffer | null {
  const objects = mkdtempSync(join(tmpdir(), "diffdeck-objects-"));
  try {
    const git = (args: string[], input?: Buffer) =>
      spawnSync("git", ["-C", repoRoot, ...args], {
        input,
        maxBuffer: Infinity,
        env: { ...process.env, GIT_OBJECT_DIRECTORY: objects },
      });
    // Unlike a diff, writing an object fails on mixed line endings if safecrlf is on.
    const write = ["-c", "core.safecrlf=false", "hash-object", "-w", "--stdin", `--path=${path}`];
    const written = git(write, contents);
    const id = written.stdout.toString().trim();
    if (written.status !== 0 || !id.startsWith(objectId)) return null;
    const blob = git(["cat-file", "blob", id]);
    return blob.status === 0 ? blob.stdout : null;
  } finally {
    rmSync(objects, { recursive: true, force: true });
  }
}

export function getImageMime(path: string): string {
  return imageMimeType(path) ?? "application/octet-stream";
}
