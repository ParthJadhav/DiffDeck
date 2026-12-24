import type { FileDiffMetadata } from "@pierre/diffs";
import type { DiffCommit, DiffFileSummary, DiffWhitespaceMode, NewFiles } from "./protocol.js";

export interface DiffSession {
  snapshotId: string;
  repoRoot: string;
  currentDirectory: string;
  diffArgs: string[];
  files: DiffFileSummary[];
  commits: DiffCommit[];
  newFiles?: NewFiles;
  /** Resolved conflicts, shown against HEAD because `diffArgs` has no ordinary patch for them. */
  headPaths: ReadonlyMap<string, string | null>;
  fileDiffs: Map<string, FileDiffMetadata>;
  unresolvedFiles: Map<string, string>;
  rawDiff: string;
}

export interface CliOptions {
  repo: string;
  port: number;
  portExplicit: boolean;
  host: string;
  openBrowser: boolean;
  debug: boolean;
  diffArgs: string[];
  editor?: string;
  structural: boolean;
  watch: boolean;
  watchInterval: number;
  write: boolean;
}

export interface DiffBuildOptions {
  debug?: boolean;
  log?: (message: string) => void;
  whitespaceMode?: DiffWhitespaceMode;
}
