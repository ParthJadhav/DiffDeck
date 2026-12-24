import type { FileDiffMetadata } from "@pierre/diffs";

export interface DependencyChange {
  name: string;
  oldVersion?: string;
  newVersion?: string;
  type: "added" | "removed" | "upgraded" | "downgraded" | "changed";
}

interface PackageVersion {
  name: string;
  version: string;
}

/** Keyed by where the package is listed, since one name can appear in several places. */
type Packages = Map<string, PackageVersion>;

/** Keys of the open containers, outermost first. Null is one opened above the hunk. */
type JsonPath = readonly (string | null)[];

interface JsonEntry {
  path: JsonPath;
  key: string;
  value: unknown;
  /** The indentation does not fit a top-level section, so a hidden key may enclose it. */
  maybeNested: boolean;
}

const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+|"/g;

/** An empty result means no version changed, or the packages could not be determined. */
export function summarizeDependencyDiff(fileDiff: FileDiffMetadata): DependencyChange[] {
  const [oldPackages, newPackages] = parseSides(fileDiff);
  // Keyed by row, so copies of a package that changed alike are listed once.
  const changes = new Map<string, DependencyChange>();
  for (const key of new Set([...oldPackages.keys(), ...newPackages.keys()])) {
    const oldPackage = oldPackages.get(key);
    const newPackage = newPackages.get(key);
    const name = (oldPackage ?? newPackage)!.name;
    const oldVersion = oldPackage?.version;
    const newVersion = newPackage?.version;
    if (oldVersion === newVersion) continue;
    let type: DependencyChange["type"];
    if (oldVersion == null) type = "added";
    else if (newVersion == null) type = "removed";
    else {
      const comparison = compareVersions(oldVersion, newVersion);
      type = comparison < 0 ? "upgraded" : comparison > 0 ? "downgraded" : "changed";
    }
    const row = JSON.stringify([name, oldVersion, newVersion]);
    changes.set(row, { name, oldVersion, newVersion, type });
  }
  // As in sortedStrings(), toSorted() is not in the project's TypeScript lib target.
  // oxlint-disable-next-line unicorn/no-array-sort
  return [...changes.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function parseSides(fileDiff: FileDiffMetadata): [Packages, Packages] {
  const { name, deletionLines, additionLines } = fileDiff;
  const isManifest = name.endsWith("package.json");
  if (!isManifest && !name.endsWith("package-lock.json")) {
    return [parseLockLines(deletionLines), parseLockLines(additionLines)];
  }
  try {
    if (fileDiff.isPartial) return parsePartialJson(fileDiff, isManifest);
    return [
      parseCompleteJson(deletionLines, isManifest),
      parseCompleteJson(additionLines, isManifest),
    ];
  } catch {
    // Malformed or ambiguous. No summary beats a partial or guessed one.
    return [new Map(), new Map()];
  }
}

function parseCompleteJson(lines: readonly string[], isManifest: boolean): Packages {
  const packages: Packages = new Map();
  const text = lines.map(normalizeLine).join("\n").trim();
  if (text === "") return packages;
  const root = JSON.parse(text) as Record<string, unknown>;
  if (isManifest) {
    for (const section of DEPENDENCY_SECTIONS) {
      for (const [name, version] of objectEntries(root[section])) {
        if (typeof version === "string") packages.set(name, { name, version });
      }
    }
    return packages;
  }
  if (root.packages == null) throw new Error("Version 1 lockfiles do not list install paths");
  for (const [path, entry] of objectEntries(root.packages)) {
    const name = installedName(path);
    const version = (entry as { version?: unknown } | null)?.version;
    if (name != null && typeof version === "string") packages.set(path, { name, version });
  }
  return packages;
}

function objectEntries(value: unknown): [string, unknown][] {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value)
    : [];
}

/** Each hunk is read on its own, because the gap before it can hide a section header. */
function parsePartialJson(fileDiff: FileDiffMetadata, isManifest: boolean): [Packages, Packages] {
  const oldPackages: Packages = new Map();
  const newPackages: Packages = new Map();
  for (const hunk of fileDiff.hunks) {
    const oldSide = scanJson(
      fileDiff.deletionLines.slice(
        hunk.deletionLineIndex,
        hunk.deletionLineIndex + hunk.deletionCount,
      ),
      hunk.deletionStart <= 1,
    );
    const newSide = scanJson(
      fileDiff.additionLines.slice(
        hunk.additionLineIndex,
        hunk.additionLineIndex + hunk.additionCount,
      ),
      hunk.additionStart <= 1,
    );
    const oldUnplaced = placeEntries(oldSide.entries, isManifest, oldPackages);
    const newUnplaced = placeEntries(newSide.entries, isManifest, newPackages);
    // Unchanged lines are on both sides, so only a changed entry can differ here.
    if (JSON.stringify(oldUnplaced) !== JSON.stringify(newUnplaced)) {
      throw new Error("A changed entry has no visible container");
    }
    // The hidden lines that follow are in a different section on each side.
    if (isManifest && JSON.stringify(oldSide.path) !== JSON.stringify(newSide.path)) {
      throw new Error("A changed section continues out of view");
    }
  }
  return [oldPackages, newPackages];
}

/** Adds the packages among the entries, and returns the candidates with an unknown container. */
function placeEntries(
  entries: readonly JsonEntry[],
  isManifest: boolean,
  packages: Packages,
): string[][] {
  const unplaced: string[][] = [];
  for (const { path, key, value, maybeNested } of entries) {
    if (key === "lockfileVersion" && value === 1) {
      throw new Error("Version 1 lockfiles do not list install paths");
    }
    if (typeof value !== "string" || (!isManifest && key !== "version")) continue;
    const container = path.at(-1);
    if (container == null) {
      unplaced.push([key, value]);
    } else if (isManifest) {
      // Two levels deep is directly inside a section of the root object.
      if (path.length !== 2 || !DEPENDENCY_SECTIONS.includes(container)) continue;
      if (maybeNested) unplaced.push([key, value]);
      else packages.set(`${container}/${key}`, { name: key, version: value });
    } else {
      const name = installedName(container);
      if (name != null) packages.set(container, { name, version: value });
    }
  }
  return unplaced;
}

/** Lists the scalar entries in a fragment of JSON, and the path still open at its end. */
function scanJson(
  lines: readonly string[],
  startsFile: boolean,
): { entries: JsonEntry[]; path: JsonPath } {
  const entries: JsonEntry[] = [];
  let path: JsonPath = startsFile ? [] : [null];
  let openIndent = 0;
  let text = "";
  let key: string | undefined;
  for (const line of lines) {
    const indent = line.search(/\S/);
    for (const token of line.match(JSON_TOKEN) ?? []) {
      if (token === "{" || token === "[") {
        path = [...path, key ?? ""];
        openIndent = indent;
        key = undefined;
      } else if (token === "}" || token === "]") {
        path = path.slice(0, -1);
        if (path.length === 0 && !startsFile) path = [null];
      } else if (token === ":") {
        key = text;
      } else if (token !== ",") {
        const value: unknown = JSON.parse(token);
        if (key == null) {
          text = String(value);
        } else {
          // Inside a top-level section, entries are indented twice as far as its header.
          const maybeNested = !startsFile && indent !== openIndent && indent !== openIndent * 2;
          entries.push({ path, key, value, maybeNested });
          key = undefined;
        }
      }
    }
  }
  return { entries, path };
}

/** The package an install path such as `node_modules/a/node_modules/@scope/b` ends in. */
function installedName(path: string): string | null {
  const folder = "node_modules/";
  const index = path.lastIndexOf(folder);
  return index === -1 ? null : path.slice(index + folder.length);
}

function parseLockLines(sourceLines: readonly string[]): Packages {
  const lines = sourceLines.map(normalizeLine);
  const result: Packages = new Map();
  for (const line of lines) {
    const json = line.match(/^\s*["']?(@?[^"':\s]+(?:\/[^"':\s]+)?)["']?\s*:\s*["']([^"']+)["']/);
    if (json != null) {
      result.set(json[1]!, { name: json[1]!, version: json[2]! });
      continue;
    }
    const yarn = line.match(/^\s*["']?(@?[^@"':\s]+(?:\/[^@"':\s]+)?)@[^:]+:["']?\s*$/);
    const version = yarn == null ? null : findNearbyVersion(lines, line);
    if (yarn != null && version != null) result.set(yarn[1]!, { name: yarn[1]!, version });
  }
  return result;
}

function findNearbyVersion(lines: string[], current: string): string | null {
  const index = lines.indexOf(current);
  for (let offset = 1; offset <= 4; offset += 1) {
    const match = lines[index + offset]?.match(/^\s*version\s+["']([^"']+)/);
    if (match != null) return match[1]!;
  }
  return null;
}

function normalizeLine(line: string): string {
  return line.replace(/\r?\n$/, "").replace(/^[+-](?=\s|["'])/, "");
}

function compareVersions(a: string, b: string): number {
  const clean = (value: string) =>
    value
      .replace(/^[^0-9]*/, "")
      .split(/[.-]/)
      .map(Number);
  const left = clean(a);
  const right = clean(b);
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return 0;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}
