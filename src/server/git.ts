import "./nodeCompat.js";
import { listCommits } from "./commits.js";
import type { FileContents, FileDiffMetadata } from "@pierre/diffs";
import type { GitStatus } from "@pierre/trees";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import {
  hasOption,
  hasRevision,
  headDiffArgs,
  optionsOf,
  readsWorkingTree,
  rootDiffArgs,
  withoutDiffFilter,
} from "./pathspecs.js";
import { DiffdeckError } from "./errors.js";
import { describeNewFiles } from "./newFiles.js";
import { processFile, processPatch } from "./patchParser.js";
import type { DiffBuildOptions, DiffSession } from "./types.js";
import type { DiffFileSummary, DiffWhitespaceMode } from "./protocol.js";
import { buildCacheKey } from "./cacheKey.js";

// Node's spawnSync defaults maxBuffer to 1 MB, which is easily exceeded by
// real-world diffs (huge lockfiles, generated code). Allow up to 512 MB so a
// single oversized file doesn't break the whole session.
const GIT_MAX_BUFFER = 512 * 1024 * 1024;
/**
 * Git reads a path argument as a glob, so `app/[id]/page.tsx` also matches
 * `app/i/page.tsx`. Every command given a path from the review needs this
 * global option, or it reads or writes files the reviewer did not choose.
 */
export const LITERAL_PATHS = "--literal-pathspecs";
const DIFF_GIT_PREFIX = "diff --git ";
const PARSER_PATH_PREFIX = ".diffdeck-parser-path";

type GitDiffHeaderPaths = {
  oldPath: string;
  newPath: string;
};

type GitPathToken = {
  value: string;
  end: number;
};

type ParserNormalizedDiff = {
  rawDiff: string;
  filePaths: Array<GitDiffHeaderPaths | undefined>;
};

type RawDiffFileContext = {
  index: number;
  startLine: number;
  endLine: number;
  header: string;
  oldPath?: string;
  newPath?: string;
};

type DiffLogger = (message: string) => void;

function gitFailure(
  message: string,
  repo: string,
  args: readonly string[],
  status: number | string | null | undefined,
  signal: string | null | undefined,
): DiffdeckError {
  return new DiffdeckError(message, [
    `repo: ${repo}`,
    `command: git ${args.join(" ")}`,
    `exit status: ${status ?? "unknown"}`,
    `signal: ${signal ?? "none"}`,
  ]);
}

function runGit(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });

  if (result.error) {
    throw new DiffdeckError(
      "Unable to run git.",
      [`repo: ${repo}`, `command: git ${args.join(" ")}`],
      result.error,
    );
  }

  if (result.status !== 0) {
    const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
    const message = stderr.length > 0 ? stderr : `git ${args.join(" ")} failed`;
    throw gitFailure(message, repo, args, result.status, result.signal);
  }

  return typeof result.stdout === "string" ? result.stdout : "";
}

function runGitAsync(repo: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", repo, ...args],
      { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error != null) {
          const message = stderr.trim().length > 0 ? stderr.trim() : error.message;
          reject(gitFailure(message, repo, args, error.code, error.signal));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function tryGit(repo: string, args: readonly string[]): string | null {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return result.status === 0 ? result.stdout : null;
}

export function resolveRepoRoot(startDirectory: string): string {
  return runGit(startDirectory, ["rev-parse", "--show-toplevel"]).trim();
}

const whitespaceFlags: Record<DiffWhitespaceMode, string[]> = {
  normal: [],
  "ignore-eol": ["--ignore-space-at-eol"],
  "ignore-space-change": ["--ignore-space-change"],
  "ignore-all": ["--ignore-all-space"],
  "ignore-blank-lines": ["--ignore-blank-lines"],
};

/**
 * The one `git diff` invocation DiffDeck parses or applies.
 *
 * core.quotePath=false keeps non-ASCII paths as raw UTF-8 instead of C-style
 * octal escapes wrapped in quotes. Git still quotes control characters such
 * as tabs and newlines; those headers are normalized before processPatch.
 * Explicit prefixes keep repository/global diff.srcPrefix, diff.dstPrefix and
 * diff.noprefix settings from changing the header format that the normalizer
 * and `git apply` consume. diff.suppressBlankEmpty drops the leading space of
 * blank context lines and diff.relative shortens paths; neither can be parsed.
 * There is no --binary: Git would encode every changed binary in full, and only
 * the "Binary files differ" line is read. It implied --patch, which options such
 * as --compact-summary need to keep the patch.
 */
function gitDiffArgs(
  diffArgs: readonly string[],
  whitespaceMode: DiffWhitespaceMode = "normal",
): string[] {
  // -R swaps the prefixes along with the sides; the parser expects a/ first.
  const reversed = hasOption(diffArgs, "-R");
  return [
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.suppressBlankEmpty=false",
    "-c",
    "diff.relative=false",
    "diff",
    `--src-prefix=${reversed ? "b/" : "a/"}`,
    `--dst-prefix=${reversed ? "a/" : "b/"}`,
    "--find-renames",
    "--submodule=diff",
    "--patch",
    "--no-color",
    "--no-ext-diff",
    ...whitespaceFlags[whitespaceMode],
    ...diffArgs,
  ];
}

export function getRawDiff(
  repoRoot: string,
  diffArgs: readonly string[],
  whitespaceMode?: DiffWhitespaceMode,
): string {
  return runGit(repoRoot, gitDiffArgs(diffArgs, whitespaceMode));
}

export function getRawDiffAsync(
  repoRoot: string,
  diffArgs: readonly string[],
  whitespaceMode?: DiffWhitespaceMode,
): Promise<string> {
  return runGitAsync(repoRoot, gitDiffArgs(diffArgs, whitespaceMode));
}

export function getFileDiff(
  repoRoot: string,
  diffArgs: readonly string[],
  paths: string | readonly string[],
  whitespaceMode: DiffWhitespaceMode,
): string {
  const separator = diffArgs.indexOf("--");
  const diffOptions = separator === -1 ? diffArgs : diffArgs.slice(0, separator);
  const pathspec = typeof paths === "string" ? [paths] : paths;
  return runGit(repoRoot, [
    LITERAL_PATHS,
    ...gitDiffArgs([...diffOptions, "--", ...pathspec], whitespaceMode),
  ]);
}

function decodeGitQuotedPathToken(input: string, startIndex: number): GitPathToken | null {
  if (input[startIndex] !== '"') return null;

  let value = "";
  let index = startIndex + 1;
  while (index < input.length) {
    const char = input[index];
    index++;

    if (char === '"') {
      return { value, end: index };
    }

    if (char !== "\\") {
      value += char;
      continue;
    }

    if (index >= input.length) {
      value += "\\";
      break;
    }

    const escaped = input[index];
    index++;
    switch (escaped) {
      case "a":
        value += "\x07";
        break;
      case "b":
        value += "\b";
        break;
      case "f":
        value += "\f";
        break;
      case "n":
        value += "\n";
        break;
      case "r":
        value += "\r";
        break;
      case "t":
        value += "\t";
        break;
      case "v":
        value += "\v";
        break;
      case "\\":
      case '"':
        value += escaped;
        break;
      default:
        if (escaped >= "0" && escaped <= "7") {
          let octal = escaped;
          for (let count = 0; count < 2 && index < input.length; count++) {
            const next = input[index];
            if (next < "0" || next > "7") break;
            octal += next;
            index++;
          }
          value += String.fromCharCode(Number.parseInt(octal, 8));
        } else {
          value += escaped;
        }
    }
  }

  return null;
}

function stripGitSidePrefix(value: string, side: "a" | "b"): string {
  const prefix = `${side}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function parseQuotedGitDiffHeader(rest: string): GitDiffHeaderPaths | null {
  const oldToken = decodeGitQuotedPathToken(rest, 0);
  if (oldToken == null) return null;

  let index = oldToken.end;
  while (rest[index] === " ") index++;

  const newToken = parseGitPathToken(rest, index);
  if (newToken == null) return null;

  return {
    oldPath: stripGitSidePrefix(oldToken.value, "a"),
    newPath: stripGitSidePrefix(newToken.value, "b"),
  };
}

function parseGitPathToken(input: string, startIndex: number): GitPathToken | null {
  if (input[startIndex] === '"') {
    return decodeGitQuotedPathToken(input, startIndex);
  }

  const value = input.slice(startIndex);
  return value.length > 0 ? { value, end: input.length } : null;
}

function findUnquotedNewPathSeparator(rest: string): number {
  // A path can itself contain " b/". For unchanged names the two sides
  // have equal length, even when Git omits the --- and +++ lines.
  const middle = (rest.length - 1) / 2;
  if (
    Number.isInteger(middle) &&
    rest.startsWith("a/") &&
    rest.startsWith(" b/", middle) &&
    rest.slice(2, middle) === rest.slice(middle + 3)
  ) {
    return middle;
  }

  let index = 0;
  while (index < rest.length) {
    if (rest[index] === '"') {
      const token = decodeGitQuotedPathToken(rest, index);
      if (token == null) return -1;
      index = token.end;
      continue;
    }
    if (rest.startsWith(' "b/', index) || rest.startsWith(" b/", index)) {
      return index;
    }
    index++;
  }
  return -1;
}

function parseGitDiffHeader(line: string): GitDiffHeaderPaths | null {
  if (!line.startsWith(DIFF_GIT_PREFIX)) return null;

  const rest = line.slice(DIFF_GIT_PREFIX.length);
  if (rest.startsWith('"')) {
    return parseQuotedGitDiffHeader(rest);
  }

  const separatorIndex = findUnquotedNewPathSeparator(rest);
  if (separatorIndex === -1) return null;
  const oldPath = stripGitSidePrefix(rest.slice(0, separatorIndex), "a");
  const newToken = parseGitPathToken(rest, separatorIndex + 1);
  if (newToken == null) return null;
  return {
    oldPath,
    newPath: stripGitSidePrefix(newToken.value, "b"),
  };
}

function parseGitMetadataPath(rawPath: string, side?: "a" | "b"): string | null {
  if (rawPath === "/dev/null") return null;

  const tokenInput = rawPath.startsWith('"') ? rawPath : rawPath.split("\t", 1)[0];
  const token = parseGitPathToken(tokenInput, 0);
  if (token == null) return null;

  return side == null ? token.value : stripGitSidePrefix(token.value, side);
}

function parseGitFileMarkerPath(line: string, marker: "---" | "+++"): string | null {
  const prefix = `${marker} `;
  if (!line.startsWith(prefix)) return null;

  const side = marker === "---" ? "a" : "b";
  return parseGitMetadataPath(line.slice(prefix.length), side);
}

function setGitHeaderPath(
  filePaths: Array<GitDiffHeaderPaths | undefined>,
  index: number,
  side: "old" | "new",
  path: string | null,
): void {
  if (path == null) return;

  const existing = filePaths[index] ?? { oldPath: path, newPath: path };
  if (side === "old") {
    existing.oldPath = path;
  } else {
    existing.newPath = path;
  }
  filePaths[index] = existing;
}

function createLogger(options: DiffBuildOptions | undefined): DiffLogger | undefined {
  if (options?.debug !== true) return undefined;
  return options.log ?? ((message) => console.error(`[diffdeck:debug] ${message}`));
}

function summarizeDiffArgs(diffArgs: string[]): string {
  return diffArgs.length === 0 ? "(none)" : diffArgs.join(" ");
}

function countLines(value: string): number {
  if (value.length === 0) return 0;
  return value.split(/\r\n|\r|\n/).length;
}

function describeRawDiffFiles(
  rawDiff: string,
  filePaths: Array<GitDiffHeaderPaths | undefined> = [],
): RawDiffFileContext[] {
  const lines = rawDiff.split(/\r\n|\r|\n/);
  const contexts: RawDiffFileContext[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.startsWith(DIFF_GIT_PREFIX)) continue;

    const previous = contexts.at(-1);
    if (previous != null) {
      previous.endLine = index;
    }

    const fileIndex = contexts.length;
    const parsed = filePaths[fileIndex] ?? parseGitDiffHeader(line) ?? undefined;
    contexts.push({
      index: fileIndex,
      startLine: index + 1,
      endLine: lines.length,
      header: line,
      oldPath: parsed?.oldPath,
      newPath: parsed?.newPath,
    });
  }

  return contexts;
}

function formatDiffFileContext(context: RawDiffFileContext): string {
  const path =
    context.newPath == null
      ? "path: unknown"
      : context.oldPath != null && context.oldPath !== context.newPath
        ? `path: ${context.oldPath} -> ${context.newPath}`
        : `path: ${context.newPath}`;

  return `file ${context.index + 1}: lines ${context.startLine}-${context.endLine}, ${path}`;
}

function createLineWindow(rawDiff: string, lineNumber: number, radius = 3): string[] {
  const lines = rawDiff.split(/\r\n|\r|\n/);
  const start = Math.max(lineNumber - radius, 1);
  const end = Math.min(lineNumber + radius, lines.length);
  const width = String(end).length;
  const windowLines: string[] = [];

  for (let line = start; line <= end; line += 1) {
    windowLines.push(`${String(line).padStart(width, " ")} | ${lines[line - 1]}`);
  }

  return windowLines;
}

function isUndefinedTrimError(error: unknown): boolean {
  return error instanceof Error && /undefined.*trim|trim.*undefined/i.test(error.message);
}

function buildParseErrorDetails(
  error: unknown,
  repoRoot: string,
  currentDirectory: string,
  diffArgs: string[],
  rawDiff: string,
  normalizedDiff: ParserNormalizedDiff,
): string[] {
  const rawContexts = describeRawDiffFiles(rawDiff, normalizedDiff.filePaths);
  const suspiciousHeader =
    rawContexts.find((context) => context.newPath == null || context.header.includes('"')) ??
    rawContexts[0];
  const details = [
    `repo: ${repoRoot}`,
    `working directory: ${currentDirectory}`,
    `git diff args: ${summarizeDiffArgs(diffArgs)}`,
    `raw diff: ${rawDiff.length} characters, ${countLines(rawDiff)} lines, ${rawContexts.length} file(s)`,
    `parser input: ${normalizedDiff.rawDiff.length} characters, ${countLines(
      normalizedDiff.rawDiff,
    )} lines`,
  ];

  if (isUndefinedTrimError(error)) {
    details.push(
      "likely cause: an unusual git diff header reached the upstream patch parser without a filename group; that parser then called .trim() on the missing filename",
    );
  }

  for (const context of rawContexts.slice(0, 5)) {
    details.push(formatDiffFileContext(context));
  }

  if (rawContexts.length > 5) {
    details.push(`... ${rawContexts.length - 5} more file(s) omitted`);
  }

  if (suspiciousHeader != null) {
    details.push("nearest raw diff lines:");
    details.push(...createLineWindow(rawDiff, suspiciousHeader.startLine));
  }

  return details;
}

function logRawDiffContext(
  logger: DiffLogger | undefined,
  rawDiff: string,
  normalizedDiff: ParserNormalizedDiff,
): void {
  if (logger == null) return;

  const contexts = describeRawDiffFiles(rawDiff, normalizedDiff.filePaths);
  logger(`raw diff has ${countLines(rawDiff)} line(s), ${rawDiff.length} character(s)`);
  logger(`normalized parser input has ${countLines(normalizedDiff.rawDiff)} line(s)`);

  for (const context of contexts) {
    logger(formatDiffFileContext(context));
    logger(`  header: ${context.header}`);
  }
}

function parserPlaceholderPath(fileIndex: number, side: "old" | "new"): string {
  return `${PARSER_PATH_PREFIX}/${fileIndex}-${side}`;
}

function splitLineEnding(line: string): { body: string; ending: string } {
  if (line.endsWith("\r\n")) return { body: line.slice(0, -2), ending: "\r\n" };
  if (line.endsWith("\n")) return { body: line.slice(0, -1), ending: "\n" };
  return { body: line, ending: "" };
}

function normalizeRawGitDiffForParser(rawDiff: string): ParserNormalizedDiff {
  const filePaths: Array<GitDiffHeaderPaths | undefined> = [];
  let currentFileIndex = -1;
  let inFileHeader = false;
  const rawDiffLines = rawDiff.split(/(?<=\n)/);
  const rawDiffForParser = rawDiffLines
    .map((line) => {
      const { body, ending } = splitLineEnding(line);
      const gitHeader = parseGitDiffHeader(body);
      if (gitHeader != null) {
        currentFileIndex = filePaths.length;
        inFileHeader = true;
        filePaths.push(gitHeader);
        return `${DIFF_GIT_PREFIX}a/${parserPlaceholderPath(
          currentFileIndex,
          "old",
        )} b/${parserPlaceholderPath(currentFileIndex, "new")}${ending}`;
      }

      if (body.startsWith(DIFF_GIT_PREFIX)) {
        currentFileIndex = filePaths.length;
        inFileHeader = true;
        filePaths.push(undefined);
        return `${DIFF_GIT_PREFIX}a/${parserPlaceholderPath(
          currentFileIndex,
          "old",
        )} b/${parserPlaceholderPath(currentFileIndex, "new")}${ending}`;
      }

      if (body.startsWith("@@ ")) {
        inFileHeader = false;
      }

      if (currentFileIndex < 0 || !inFileHeader) return line;

      const oldPlaceholder = parserPlaceholderPath(currentFileIndex, "old");
      const newPlaceholder = parserPlaceholderPath(currentFileIndex, "new");
      if (body.startsWith("--- ") && body !== "--- /dev/null") {
        setGitHeaderPath(filePaths, currentFileIndex, "old", parseGitFileMarkerPath(body, "---"));
        return `--- a/${oldPlaceholder}${ending}`;
      }
      if (body.startsWith("+++ ") && body !== "+++ /dev/null") {
        setGitHeaderPath(filePaths, currentFileIndex, "new", parseGitFileMarkerPath(body, "+++"));
        return `+++ b/${newPlaceholder}${ending}`;
      }
      if (body.startsWith("rename from ")) {
        const oldPath = parseGitMetadataPath(body.slice("rename from ".length));
        setGitHeaderPath(filePaths, currentFileIndex, "old", oldPath);
        return `rename from ${oldPlaceholder}${ending}`;
      }
      if (body.startsWith("rename to ")) {
        const newPath = parseGitMetadataPath(body.slice("rename to ".length));
        setGitHeaderPath(filePaths, currentFileIndex, "new", newPath);
        return `rename to ${newPlaceholder}${ending}`;
      }

      return line;
    })
    .join("");

  return { rawDiff: rawDiffForParser, filePaths };
}

function assertResolvedParserPaths(rawDiff: string, normalizedDiff: ParserNormalizedDiff): void {
  const unresolvedIndex = normalizedDiff.filePaths.findIndex((paths) => paths == null);
  if (unresolvedIndex === -1) return;

  const context = describeRawDiffFiles(rawDiff, normalizedDiff.filePaths)[unresolvedIndex];
  throw new DiffdeckError("Unable to resolve a changed file path.", [
    context == null ? `file ${unresolvedIndex + 1}` : formatDiffFileContext(context),
    ...(context == null ? [] : [`header: ${context.header}`]),
    "DiffDeck did not expose its internal parser placeholder as a repository file.",
  ]);
}

function mapChangeTypeToGitStatus(type: FileDiffMetadata["type"]): GitStatus {
  switch (type) {
    case "new":
      return "added";
    case "deleted":
      return "deleted";
    case "rename-pure":
    case "rename-changed":
      return "renamed";
    case "change":
    default:
      return "modified";
  }
}

function countChanges(fileDiff: FileDiffMetadata): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;

  for (const hunk of fileDiff.hunks) {
    for (const block of hunk.hunkContent) {
      if (block.type === "change") {
        additions += block.additions;
        deletions += block.deletions;
      }
    }
  }

  return { additions, deletions };
}

function hasMergeConflictMarkers(contents: string): boolean {
  return (
    /^<<<<<<< .+$/m.test(contents) && /^=======$/m.test(contents) && /^>>>>>>> .+$/m.test(contents)
  );
}

function readWorktreeFile(
  repoRoot: string,
  path: string,
  encoding: "utf8" | "latin1" = "utf8",
): string | null {
  const absolutePath = join(repoRoot, path);
  if (!existsSync(absolutePath)) return null;
  try {
    if (lstatSync(absolutePath).isSymbolicLink()) return readlinkSync(absolutePath, encoding);
    return readFileSync(absolutePath, encoding);
  } catch {
    return null;
  }
}

// Limit both the number of requests and the temporary copy of their contents.
const INDEX_BATCH_SIZE = 256;

function readIndexBatch(repoRoot: string, paths: string[]): Map<string, string> {
  const contents = new Map<string, string>();
  // --batch reads one revision per line. Leave unusual paths to git show.
  const requests = paths.filter((path) => !/[\r\n]/.test(path));
  if (requests.length < 2) return contents;
  const result = spawnSync("git", ["-C", repoRoot, "cat-file", "--batch"], {
    input: requests.map((path) => `:${path}\n`).join(""),
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return contents;

  // Git reports byte lengths. Decode only the blob itself, after checking
  // its trailing separator, so multibyte text cannot shift the next read.
  const output = result.stdout;
  let offset = 0;
  for (const path of requests) {
    const newline = output.indexOf(10, offset);
    if (newline < 0) break;
    const header = output.toString("utf8", offset, newline);
    offset = newline + 1;
    if (header === `:${path} missing`) continue;
    const match = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    if (!match) break;
    const end = offset + Number(match[1]);
    if (output[end] !== 10) break;
    contents.set(path, output.toString("utf8", offset, end));
    offset = end + 1;
  }
  return contents;
}

function createFileContents(name: string, contents: string): FileContents {
  return {
    name,
    contents,
    cacheKey: buildCacheKey("contents", name, contents),
  };
}

function isBinaryFileDiff(rawFileDiff: string | undefined): boolean {
  if (rawFileDiff == null) return false;
  return /^(?:GIT binary patch|Binary files [^\n]* differ)$/m.test(rawFileDiff);
}

function splitRawDiffFiles(rawDiff: string): string[] {
  return rawDiff
    .split(/(?=^diff --git)/gm)
    .map((fileDiff) => fileDiff.trimStart())
    .filter((fileDiff) => fileDiff.startsWith("diff --git"));
}

function stripCombinedDiffFiles(rawDiff: string): string {
  let skippingCombinedFile = false;
  return rawDiff
    .split(/(?<=\n)/)
    .filter((line) => {
      if (/^diff --(?:cc|combined) /.test(line)) {
        skippingCombinedFile = true;
        return false;
      }
      if (line.startsWith(DIFF_GIT_PREFIX)) skippingCombinedFile = false;
      if (line.startsWith("* Unmerged path ")) return false;
      return !skippingCombinedFile;
    })
    .join("");
}

function applyGitHeaderPaths(
  fileDiff: FileDiffMetadata,
  gitHeaderPaths: GitDiffHeaderPaths | undefined,
): FileDiffMetadata {
  if (gitHeaderPaths == null) return fileDiff;

  fileDiff.name = gitHeaderPaths.newPath;
  if (fileDiff.type === "rename-pure" || fileDiff.type === "rename-changed") {
    fileDiff.prevName = gitHeaderPaths.oldPath;
  } else {
    delete fileDiff.prevName;
  }

  return fileDiff;
}

function hydrateFileDiff(
  repoRoot: string,
  indexContents: ReadonlyMap<string, string>,
  rawFileDiff: string | undefined,
  partialFileDiff: FileDiffMetadata,
  gitHeaderPaths: GitDiffHeaderPaths | undefined,
  logger: DiffLogger | undefined,
): FileDiffMetadata {
  if (rawFileDiff == null) {
    logger?.(`hydrate ${partialFileDiff.name}: skipped — no raw file diff`);
    return partialFileDiff;
  }

  const oldPath = gitHeaderPaths?.oldPath ?? partialFileDiff.prevName ?? partialFileDiff.name;
  const newPath = gitHeaderPaths?.newPath ?? partialFileDiff.name;
  const oldContents =
    partialFileDiff.type === "new"
      ? ""
      : (indexContents.get(oldPath) ?? tryGit(repoRoot, ["show", `:${oldPath}`]));
  const newContents = partialFileDiff.type === "deleted" ? "" : readWorktreeFile(repoRoot, newPath);

  if (oldContents == null) {
    logger?.(
      `hydrate ${newPath}: failed — readIndexFile returned null for "${oldPath}" (git show :${oldPath})`,
    );
    return partialFileDiff;
  }
  if (newContents == null) {
    logger?.(`hydrate ${newPath}: failed — readWorktreeFile returned null for "${newPath}"`);
    return partialFileDiff;
  }

  try {
    return applyGitHeaderPaths(
      processFile(rawFileDiff, {
        cacheKey: partialFileDiff.cacheKey,
        isGitDiff: true,
        oldFile: createFileContents(oldPath, oldContents),
        newFile: createFileContents(newPath, newContents),
        throwOnError: true,
      }) ?? partialFileDiff,
      gitHeaderPaths,
    );
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    logger?.(
      `hydrate ${newPath}: processFile threw — ${message} (oldLen=${oldContents.length}, newLen=${newContents.length})`,
    );
    return partialFileDiff;
  }
}

function getComparison(diffArgs: readonly string[]): "cached" | "revision" | "worktree" {
  if (hasOption(diffArgs, "--cached") || hasOption(diffArgs, "--staged")) return "cached";
  return hasRevision(diffArgs) ? "revision" : "worktree";
}

/** Paths Git still records as conflicted, within the scope the reviewer asked for. */
function getUnmergedPaths(repoRoot: string, diffArgs: readonly string[]): string[] {
  const options = optionsOf(diffArgs);
  const output = tryGit(repoRoot, [
    "-c",
    "diff.relative=false",
    "diff",
    ...withoutDiffFilter(options),
    "--name-only",
    "-z",
    "--diff-filter=U",
    ...diffArgs.slice(options.length),
  ]);
  return output?.split("\0").filter((path) => path.length > 0) ?? [];
}

/**
 * Every path the index still holds as unmerged. `git diff HEAD` prints these as
 * ordinary changes, so its own output cannot tell which files are conflicted.
 */
function listIndexConflicts(repoRoot: string): Set<string> {
  // Each entry is "mode sha stage<TAB>path", once for every stage of the path.
  const entries = tryGit(repoRoot, ["ls-files", "-u", "-z"])?.split("\0") ?? [];
  return new Set(
    entries.filter((entry) => entry !== "").map((entry) => entry.slice(entry.indexOf("\t") + 1)),
  );
}

/** Files Git neither tracks nor ignores, within the paths the reviewer asked for. */
function listUntrackedFiles(repoRoot: string, diffArgs: readonly string[]): string[] {
  const pathspecs = diffArgs.slice(optionsOf(diffArgs).length);
  const output = tryGit(repoRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    ...pathspecs,
  ]);
  // A repository nested inside this one is listed as "folder/", and is not a file to review.
  return output?.split("\0").filter((path) => path !== "" && !path.endsWith("/")) ?? [];
}

/**
 * Git prints conflicted files as a combined diff, or only as "Unmerged path".
 * Once the markers are gone nothing else shows the file until it is staged, so
 * review it against HEAD, like any other change. Options such as --theirs
 * already give these files an ordinary patch, which wins.
 */
function findResolvedConflicts(
  repoRoot: string,
  unmergedPaths: readonly string[],
  shownDiff: string,
): string[] {
  if (unmergedPaths.length === 0) return [];
  const shown = new Set(describeRawDiffFiles(shownDiff).map((file) => file.newPath));
  return unmergedPaths.filter((path) => {
    if (shown.has(path)) return false;
    const contents = readWorktreeFile(repoRoot, path);
    return contents == null || !hasMergeConflictMarkers(contents);
  });
}

/** Git prints the same combined diff for every resolution, so watching needs the files too. */
export function resolvedConflictsChanged(repoRoot: string, session: DiffSession): boolean {
  return [...session.headPaths].some(
    ([path, contents]) => readWorktreeFile(repoRoot, path, "latin1") !== contents,
  );
}

function getHeadDiff(
  repoRoot: string,
  diffArgs: readonly string[],
  paths: readonly string[],
  whitespaceMode: DiffWhitespaceMode | undefined,
): string {
  if (paths.length === 0) return "";
  return (
    tryGit(repoRoot, [
      "--literal-pathspecs",
      ...gitDiffArgs([...headDiffArgs(diffArgs), "--", ...paths], whitespaceMode),
    ]) ?? ""
  );
}

function createSummary(fileDiff: FileDiffMetadata): DiffFileSummary {
  const { additions, deletions } = countChanges(fileDiff);

  return {
    path: fileDiff.name,
    prevPath: fileDiff.prevName,
    diffId: fileDiff.cacheKey ?? buildCacheKey("file", fileDiff.name, JSON.stringify(fileDiff)),
    changeType: fileDiff.type,
    gitStatus: mapChangeTypeToGitStatus(fileDiff.type),
    additions,
    deletions,
  };
}

function isTypeChangePair(first: FileDiffMetadata, second: FileDiffMetadata): boolean {
  return (
    first.name === second.name &&
    ((first.type === "deleted" && second.type === "new") ||
      (first.type === "new" && second.type === "deleted"))
  );
}

function mergeTypeChangePair(first: FileDiffMetadata, second: FileDiffMetadata): FileDiffMetadata {
  const deleted = first.type === "deleted" ? first : second;
  const added = first.type === "new" ? first : second;
  const splitOffset = deleted.splitLineCount;
  const unifiedOffset = deleted.unifiedLineCount;
  const addedHunks = added.hunks.map((hunk) => ({
    ...hunk,
    splitLineStart: hunk.splitLineStart + splitOffset,
    unifiedLineStart: hunk.unifiedLineStart + unifiedOffset,
  }));

  return {
    ...added,
    cacheKey: buildCacheKey(
      "type-change",
      added.name,
      `${deleted.cacheKey ?? "deleted"}\0${added.cacheKey ?? "added"}`,
    ),
    deletionLines: deleted.deletionLines,
    hunks: [...deleted.hunks, ...addedHunks],
    isPartial: deleted.isPartial || added.isPartial,
    prevMode: deleted.mode,
    prevObjectId: deleted.prevObjectId,
    splitLineCount: deleted.splitLineCount + added.splitLineCount,
    type: "change",
    unifiedLineCount: deleted.unifiedLineCount + added.unifiedLineCount,
  };
}

export function buildDiffSession(
  repoRoot: string,
  currentDirectory: string,
  diffArgs: string[],
  options?: DiffBuildOptions,
): DiffSession {
  const args = rootDiffArgs(repoRoot, currentDirectory, diffArgs);
  return buildDiffSessionFromRawDiff(
    repoRoot,
    currentDirectory,
    args,
    getRawDiff(repoRoot, args, options?.whitespaceMode),
    options,
  );
}

export function buildDiffSessionFromRawDiff(
  repoRoot: string,
  currentDirectory: string,
  diffArgs: string[],
  rawDiff: string,
  options?: DiffBuildOptions,
): DiffSession {
  const commits = listCommits(repoRoot, diffArgs);
  const logger = createLogger(options);
  logger?.(`repo root: ${repoRoot}`);
  logger?.(`working directory: ${currentDirectory}`);
  logger?.(`git diff args: ${summarizeDiffArgs(diffArgs)}`);

  const fileDiffs = new Map<string, FileDiffMetadata>();
  const files: DiffFileSummary[] = [];
  const unresolvedFiles = new Map<string, string>();
  const relativeDirectory = relative(repoRoot, currentDirectory);
  const currentDirectoryDisplay =
    relativeDirectory.length === 0 || relativeDirectory.startsWith("..") ? "." : relativeDirectory;

  const unmergedPaths = getUnmergedPaths(repoRoot, diffArgs);
  // Marker text alone is not a conflict: a Git guide or a test fixture can contain it.
  const indexConflicts = readsWorkingTree(diffArgs)
    ? listIndexConflicts(repoRoot)
    : new Set<string>();
  // Reviews of the index have no resolution to show yet, and Git already
  // prints ordinary patches when it compares the worktree with a revision.
  const comparesWithIndex = getComparison(diffArgs) === "worktree";
  const shownDiff = stripCombinedDiffFiles(rawDiff);
  const headPaths = comparesWithIndex
    ? findResolvedConflicts(repoRoot, unmergedPaths, shownDiff)
    : [];
  const parseableRawDiff =
    shownDiff + getHeadDiff(repoRoot, diffArgs, headPaths, options?.whitespaceMode);
  if (parseableRawDiff.trim().length > 0) {
    const normalizedDiff = normalizeRawGitDiffForParser(parseableRawDiff);
    logRawDiffContext(logger, parseableRawDiff, normalizedDiff);
    assertResolvedParserPaths(parseableRawDiff, normalizedDiff);
    let parsedPatch: ReturnType<typeof processPatch>;
    try {
      parsedPatch = processPatch(normalizedDiff.rawDiff, "diffdeck", true);
    } catch (error) {
      throw new DiffdeckError(
        "Failed to parse git diff output.",
        buildParseErrorDetails(
          error,
          repoRoot,
          currentDirectory,
          diffArgs,
          parseableRawDiff,
          normalizedDiff,
        ),
        error,
      );
    }
    const rawFileDiffs = splitRawDiffFiles(parseableRawDiff);
    const parserRawFileDiffs = splitRawDiffFiles(normalizedDiff.rawDiff);
    const canHydrateFromWorktree = diffArgs.length === 0;
    const binaryFiles = rawFileDiffs.map(isBinaryFileDiff);
    let indexContents = new Map<string, string>();
    logger?.(`upstream parser returned ${parsedPatch.files.length} file(s)`);
    for (const [index, partialFileDiff] of parsedPatch.files.entries()) {
      const rawFileDiff = rawFileDiffs[index];
      const parserRawFileDiff = parserRawFileDiffs[index];
      const gitHeaderPaths = normalizedDiff.filePaths[index];
      logger?.(
        `processing parsed file ${index + 1}: ${gitHeaderPaths?.oldPath ?? "unknown"} -> ${
          gitHeaderPaths?.newPath ?? partialFileDiff.name
        }`,
      );
      applyGitHeaderPaths(partialFileDiff, gitHeaderPaths);
      if (canHydrateFromWorktree && index % INDEX_BATCH_SIZE === 0) {
        const paths = parsedPatch.files
          .slice(index, index + INDEX_BATCH_SIZE)
          .flatMap((file, i) => {
            const path = normalizedDiff.filePaths[index + i]?.oldPath;
            return path == null || file.type === "new" || binaryFiles[index + i] ? [] : [path];
          });
        indexContents = readIndexBatch(repoRoot, paths);
      }
      const binary = binaryFiles[index];
      const fileDiff =
        canHydrateFromWorktree && !binary
          ? hydrateFileDiff(
              repoRoot,
              indexContents,
              parserRawFileDiff,
              partialFileDiff,
              gitHeaderPaths,
              logger,
            )
          : partialFileDiff;
      fileDiff.cacheKey = buildCacheKey("diff", fileDiff.name, rawFileDiff ?? rawDiff);
      const existingFileDiff = fileDiffs.get(fileDiff.name);
      const mergedFileDiff =
        existingFileDiff != null && isTypeChangePair(existingFileDiff, fileDiff)
          ? mergeTypeChangePair(existingFileDiff, fileDiff)
          : fileDiff;
      fileDiffs.set(mergedFileDiff.name, mergedFileDiff);
      const summary = createSummary(mergedFileDiff);
      if (binary) {
        summary.isBinary = true;
      }
      const contents =
        !binary && indexConflicts.has(mergedFileDiff.name)
          ? readWorktreeFile(repoRoot, mergedFileDiff.name)
          : null;
      if (contents != null && hasMergeConflictMarkers(contents)) {
        summary.hasMergeConflicts = true;
        unresolvedFiles.set(mergedFileDiff.name, contents);
      }
      const existingSummaryIndex = files.findIndex((entry) => entry.path === mergedFileDiff.name);
      if (existingFileDiff != null && isTypeChangePair(existingFileDiff, fileDiff)) {
        if (existingSummaryIndex >= 0) {
          const existingSummary = files[existingSummaryIndex];
          summary.isBinary ||= existingSummary?.isBinary;
          summary.hasMergeConflicts ||= existingSummary?.hasMergeConflicts;
          files[existingSummaryIndex] = summary;
        }
      } else {
        files.push(summary);
      }
    }
  }

  for (const path of unmergedPaths) {
    const contents = readWorktreeFile(repoRoot, path);
    if (contents == null || !hasMergeConflictMarkers(contents)) {
      // No patch to show, yet Git still needs a decision about this file.
      if (!files.some((file) => file.path === path)) {
        files.push({
          path,
          diffId: buildCacheKey("unmerged", path, contents ?? ""),
          changeType: "change",
          gitStatus: "modified",
          additions: 0,
          deletions: 0,
          hasMergeConflicts: true,
          isUndecidedConflict: true,
        });
      }
      continue;
    }
    unresolvedFiles.set(path, contents);
    if (files.some((file) => file.path === path)) {
      for (const file of files) {
        if (file.path === path) file.hasMergeConflicts = true;
      }
      continue;
    }
    files.push({
      path,
      diffId: buildCacheKey("conflict", path, contents),
      changeType: "change",
      gitStatus: "modified",
      additions: 0,
      deletions: 0,
      hasMergeConflicts: true,
    });
  }

  const snapshotId = buildCacheKey(
    "session",
    `${repoRoot}:${diffArgs.join("\0")}`,
    files.map((file) => `${file.path}:${file.diffId}`).join("\n"),
  );

  return {
    snapshotId,
    repoRoot,
    currentDirectory: currentDirectoryDisplay,
    diffArgs,
    files,
    // latin1 keeps every byte, so two versions of an image never look the same.
    headPaths: new Map(headPaths.map((path) => [path, readWorktreeFile(repoRoot, path, "latin1")])),
    commits,
    newFiles: readsWorkingTree(diffArgs)
      ? describeNewFiles(repoRoot, currentDirectory, listUntrackedFiles(repoRoot, diffArgs))
      : undefined,
    fileDiffs,
    unresolvedFiles,
    rawDiff,
  };
}
