/**
 * The HTTP contract between the DiffDeck server and its browser client.
 * The client bundles this module, so it must stay free of Node APIs.
 */
import type { FileContents, FileDiffMetadata } from "@pierre/diffs";
import type { GitStatus } from "@pierre/trees";

export const diffWhitespaceModes = [
  "normal",
  "ignore-eol",
  "ignore-space-change",
  "ignore-all",
  "ignore-blank-lines",
] as const;

export type DiffWhitespaceMode = (typeof diffWhitespaceModes)[number];

export function isDiffWhitespaceMode(value: unknown): value is DiffWhitespaceMode {
  return typeof value === "string" && diffWhitespaceModes.includes(value as DiffWhitespaceMode);
}

export function reviewPacketFilename(snapshotId?: string): string {
  const snapshot = snapshotId?.replace(/[^a-z0-9_-]/gi, "").slice(-16);
  return `diffdeck-review-${snapshot || "packet"}.json`;
}

export type WriteAction = "stage" | "unstage" | "revert";

export interface DiffFileSummary {
  path: string;
  prevPath?: string;
  diffId: string;
  changeType: FileDiffMetadata["type"];
  gitStatus: GitStatus;
  additions: number;
  deletions: number;
  hasMergeConflicts?: boolean;
  /** Git lists the file as conflicted, but no conflict text or patch exists to show. */
  isUndecidedConflict?: boolean;
  isBinary?: boolean;
}

/** Newest commits kept when a range is longer than a reviewer can read. */
export const COMMIT_LIMIT = 100;

/** One commit inside the reviewed range, with the author's own explanation. */
export interface DiffCommit {
  sha: string;
  author: string;
  /** Author date, ISO 8601. */
  date: string;
  subject: string;
  body: string;
}

/** Untracked files, which `git diff` leaves out of a working-tree review. */
export interface NewFiles {
  count: number;
  /** The first few names, relative to the repository root. */
  paths: string[];
  /** Adds exactly `paths` to the diff when run in the folder the review started in. */
  command: string;
}

/** GET /api/session and POST /api/preferences. */
export interface SessionPayload {
  snapshotId: string;
  repoRoot: string;
  currentDirectory: string;
  diffArgs: string[];
  files: DiffFileSummary[];
  /** Commits the diff covers, oldest first; empty for working-tree and index diffs. */
  commits?: DiffCommit[];
  /** Absent when nothing is left out, and for index and commit reviews. */
  newFiles?: NewFiles;
  preferences?: {
    whitespaceMode: DiffWhitespaceMode;
  };
  capabilities?: {
    editor: boolean;
    structural: boolean;
    watch: boolean;
    write: boolean;
    writeActions: WriteAction[];
  };
}

/** GET /api/unresolved-file */
export type UnresolvedFilePayload = FileContents;

export type ImageSideName = "old" | "new";

const imageMimeTypes: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
};

/** The MIME type of a path the image preview supports, or null. */
export function imageMimeType(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? null : (imageMimeTypes[name.slice(dot + 1).toLowerCase()] ?? null);
}

/** GET /api/image */
export interface ImageSidePayload {
  bytes: number;
  data: string;
  mimeType: string;
  path: string;
  side: ImageSideName;
}

/** GET /api/structural */
export interface StructuralPayload {
  output: string;
}

/** POST /api/write */
export interface WriteRequest {
  action: WriteAction;
  hunkIndex?: number;
  path: string;
  snapshotId: string;
}

export interface WriteResult {
  ok: true;
  snapshotId: string;
}

/** Server-sent events on GET /api/events. */
export interface SnapshotEvent {
  snapshotId: string;
  reason: "watch" | "write";
}
