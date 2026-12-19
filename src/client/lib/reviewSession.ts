import type { AnnotationSide } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs";
import { parseNoteIntent, type CommentExportRecord, type NoteIntent } from "./commentExport.js";
import { emptyReviewFilters, sanitizeReviewFilters, type ReviewFilters } from "./fileFilters.js";
import { sanitizeStringArray, sortedStrings } from "./strings.js";

export const REVIEW_SESSION_VERSION = 5;

export type ReviewCommentKind = "comment-form" | "comment";
export type ReviewCommentStatus = "open" | "resolved" | "stale";
export type ReviewMode = "all" | "focus";
export type FileOrder = "path" | "status" | "size";
export type FileViewMode = "tree" | "list";
export type ReviewSurface = "rich" | "accessible";

export interface ReviewAnnotationMetadata {
  body: string;
  id: string;
  intent?: NoteIntent;
  kind: ReviewCommentKind;
  previousBody?: string;
  /** The saved label while an edit is open, restored on cancel. */
  previousIntent?: NoteIntent;
}

export interface ReviewAnnotation {
  side: AnnotationSide;
  lineNumber: number;
  metadata: ReviewAnnotationMetadata;
}

export interface ReviewSessionFile {
  diffId: string;
  path: string;
  prevPath?: string;
}

export interface ReviewSessionSnapshot {
  diffArgs: string[];
  files: ReviewSessionFile[];
  repoRoot: string;
  snapshotId: string;
}

/**
 * The reviewer's overall note, stamped with the snapshot it was written for so
 * it is never handed off against a diff the reviewer has not seen.
 */
export interface ReviewSummary {
  body: string;
  snapshotId: string;
}

export interface NoteDraft {
  body: string;
  intent?: NoteIntent;
}

export interface ReviewSessionState {
  annotationsByFile: Record<string, ReviewAnnotation[]>;
  collapsedPaths: string[];
  commentExports: CommentExportRecord[];
  fileIdentities: Record<string, string>;
  fileCommentDrafts: Record<string, NoteDraft>;
  fileOrder: FileOrder;
  fileViewMode: FileViewMode;
  filters: ReviewFilters;
  identity: string;
  reviewMode: ReviewMode;
  reviewSummary: ReviewSummary | null;
  reviewSurface: ReviewSurface;
  selectedPath: string | null;
  snapshotId: string;
  version: typeof REVIEW_SESSION_VERSION;
  viewedPaths: string[];
}

export function createReviewSessionIdentity(snapshot: ReviewSessionSnapshot): string {
  const source = JSON.stringify([snapshot.repoRoot, snapshot.diffArgs]);
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `diffdeck.review.${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function createReviewSession(
  snapshot: ReviewSessionSnapshot,
  autoCollapsedPaths: readonly string[] = [],
): ReviewSessionState {
  return {
    annotationsByFile: {},
    collapsedPaths: uniqueExistingPaths(autoCollapsedPaths, snapshot.files),
    commentExports: [],
    fileIdentities: buildFileIdentities(snapshot.files),
    fileCommentDrafts: {},
    fileOrder: "path",
    fileViewMode: "tree",
    filters: { ...emptyReviewFilters },
    identity: createReviewSessionIdentity(snapshot),
    reviewMode: "all",
    reviewSummary: null,
    reviewSurface: "rich",
    selectedPath: snapshot.files[0]?.path ?? null,
    snapshotId: snapshot.snapshotId,
    version: REVIEW_SESSION_VERSION,
    viewedPaths: [],
  };
}

export function parseReviewSession(
  raw: string | null,
  snapshot: ReviewSessionSnapshot,
  autoCollapsedPaths: readonly string[] = [],
): ReviewSessionState {
  if (raw == null) return createReviewSession(snapshot, autoCollapsedPaths);

  try {
    const candidate = JSON.parse(raw) as Omit<Partial<ReviewSessionState>, "version"> & {
      version?: number;
      fileCommentDraftIntents?: unknown;
    };
    if (
      (candidate.version !== 1 &&
        candidate.version !== 2 &&
        candidate.version !== 3 &&
        candidate.version !== 4 &&
        candidate.version !== REVIEW_SESSION_VERSION) ||
      candidate.identity !== createReviewSessionIdentity(snapshot)
    ) {
      return createReviewSession(snapshot, autoCollapsedPaths);
    }

    const intents = sanitizeStringRecord(candidate.fileCommentDraftIntents);
    const hydrated: ReviewSessionState = {
      annotationsByFile: sanitizeAnnotations(candidate.annotationsByFile),
      collapsedPaths: sanitizeStringArray(candidate.collapsedPaths),
      commentExports: sanitizeCommentExports(candidate.commentExports),
      fileIdentities: sanitizeStringRecord(candidate.fileIdentities),
      fileCommentDrafts: Object.fromEntries(
        Object.entries(sanitizeStringRecord(candidate.fileCommentDrafts)).map(([path, body]) => [
          path,
          { body, intent: parseNoteIntent(intents[path]) },
        ]),
      ),
      fileOrder:
        candidate.fileOrder === "status" || candidate.fileOrder === "size"
          ? candidate.fileOrder
          : "path",
      fileViewMode: candidate.fileViewMode === "list" ? "list" : "tree",
      filters: sanitizeReviewFilters(candidate.filters),
      identity: candidate.identity,
      reviewMode: candidate.reviewMode === "focus" ? "focus" : "all",
      reviewSummary: sanitizeReviewSummary(candidate.reviewSummary),
      reviewSurface: candidate.reviewSurface === "accessible" ? "accessible" : "rich",
      selectedPath: typeof candidate.selectedPath === "string" ? candidate.selectedPath : null,
      snapshotId: typeof candidate.snapshotId === "string" ? candidate.snapshotId : "",
      version: REVIEW_SESSION_VERSION,
      viewedPaths: sanitizeStringArray(candidate.viewedPaths),
    };
    return reconcileReviewSession(hydrated, snapshot, autoCollapsedPaths);
  } catch {
    return createReviewSession(snapshot, autoCollapsedPaths);
  }
}

export function serializeReviewSession(state: ReviewSessionState): string {
  // Older clients still read file drafts as plain text. Store labels alongside them.
  const drafts = Object.entries(state.fileCommentDrafts);
  return JSON.stringify({
    ...state,
    fileCommentDrafts: Object.fromEntries(drafts.map(([path, draft]) => [path, draft.body])),
    fileCommentDraftIntents: Object.fromEntries(
      drafts.map(([path, draft]) => [path, draft.intent]),
    ),
  });
}

export function reconcileReviewSession(
  current: ReviewSessionState,
  snapshot: ReviewSessionSnapshot,
  autoCollapsedPaths: readonly string[] = [],
): ReviewSessionState {
  const identity = createReviewSessionIdentity(snapshot);
  if (current.identity !== identity) return createReviewSession(snapshot, autoCollapsedPaths);
  if (current.snapshotId === snapshot.snapshotId) {
    return normalizeCurrentPaths(current, snapshot.files);
  }

  const nextIdentities = buildFileIdentities(snapshot.files);
  const currentPaths = new Set(snapshot.files.map((file) => file.path));
  const renamedPaths = new Map(
    snapshot.files.flatMap((file) =>
      file.prevPath != null && file.prevPath !== file.path ? [[file.prevPath, file.path]] : [],
    ),
  );
  const changedPaths = new Set<string>();
  for (const [path, diffId] of Object.entries(current.fileIdentities)) {
    if (nextIdentities[path] !== diffId) changedPaths.add(path);
  }

  const nextComments = current.commentExports.map((comment) => {
    const renamedPath = renamedPaths.get(comment.filePath);
    const nextPath = renamedPath ?? comment.filePath;
    if (comment.scope === "file" && currentPaths.has(nextPath)) {
      return renamedPath == null && comment.status !== "stale"
        ? comment
        : {
            ...comment,
            filePath: nextPath,
            snapshotId: snapshot.snapshotId,
            status: "open" as const,
          };
    }
    return changedPaths.has(comment.filePath) ||
      renamedPath != null ||
      !currentPaths.has(comment.filePath)
      ? { ...comment, filePath: renamedPath ?? comment.filePath, status: "stale" as const }
      : comment;
  });
  const nextAnnotations = { ...current.annotationsByFile };
  const nextFileCommentDrafts: Record<string, NoteDraft> = {};
  for (const [path, draft] of Object.entries(current.fileCommentDrafts)) {
    const nextPath = renamedPaths.get(path) ?? path;
    if (currentPaths.has(nextPath)) nextFileCommentDrafts[nextPath] = draft;
  }
  for (const [previousPath, nextPath] of renamedPaths) {
    if (nextAnnotations[previousPath] == null) continue;
    nextAnnotations[nextPath] = nextAnnotations[previousPath];
    delete nextAnnotations[previousPath];
  }
  const nextViewed = current.viewedPaths.filter(
    (path) => currentPaths.has(path) && !changedPaths.has(path),
  );
  const nextCollapsed = uniqueExistingPaths(
    [...current.collapsedPaths, ...autoCollapsedPaths.filter((path) => changedPaths.has(path))],
    snapshot.files,
  );
  const selectedPath =
    current.selectedPath == null
      ? (snapshot.files[0]?.path ?? null)
      : (renamedPaths.get(current.selectedPath) ??
        (currentPaths.has(current.selectedPath)
          ? current.selectedPath
          : (snapshot.files[0]?.path ?? null)));

  return {
    ...current,
    annotationsByFile: nextAnnotations,
    collapsedPaths: nextCollapsed,
    commentExports: nextComments,
    fileIdentities: nextIdentities,
    fileCommentDrafts: nextFileCommentDrafts,
    selectedPath,
    snapshotId: snapshot.snapshotId,
    viewedPaths: nextViewed,
  };
}

export function updateReviewPathSet(
  values: readonly string[],
  path: string,
  enabled: boolean,
): string[] {
  const next = new Set(values);
  if (enabled) next.add(path);
  else next.delete(path);
  return sortedStrings(next);
}

export function updateReviewAnnotations(
  annotationsByFile: Readonly<Record<string, ReviewAnnotation[]>>,
  path: string,
  updater: (current: ReviewAnnotation[]) => ReviewAnnotation[],
): Record<string, ReviewAnnotation[]> {
  const previous = annotationsByFile[path] ?? [];
  const next = updater(previous);
  if (next === previous) return annotationsByFile as Record<string, ReviewAnnotation[]>;
  if (next.length === 0) {
    if (!(path in annotationsByFile))
      return annotationsByFile as Record<string, ReviewAnnotation[]>;
    const { [path]: _removed, ...rest } = annotationsByFile;
    return rest;
  }
  return { ...annotationsByFile, [path]: next };
}

/**
 * Notes live in two shapes: the exported records (what the packet carries)
 * and the per-file annotations the diff renders. These three operations are
 * the only way to change a saved note, so both shapes always agree.
 */
export function saveReviewComment(
  state: ReviewSessionState,
  comment: CommentExportRecord,
): ReviewSessionState {
  const annotationsByFile =
    comment.scope === "line"
      ? updateReviewAnnotations(state.annotationsByFile, comment.filePath, (current) => {
          const metadata = {
            body: comment.body,
            id: comment.id,
            intent: comment.intent,
            kind: "comment" as const,
          };
          return current.some((annotation) => annotation.metadata.id === comment.id)
            ? current.map((annotation) =>
                annotation.metadata.id === comment.id
                  ? {
                      ...annotation,
                      metadata: {
                        ...annotation.metadata,
                        ...metadata,
                        previousBody: undefined,
                        previousIntent: undefined,
                      },
                    }
                  : annotation,
              )
            : [...current, { side: comment.side, lineNumber: comment.lineNumber, metadata }];
        })
      : state.annotationsByFile;
  return {
    ...state,
    annotationsByFile,
    commentExports: upsertComment(state.commentExports, comment),
  };
}

/** Edits a saved note's body, label or status without touching an open composer. */
export function updateReviewComment(
  state: ReviewSessionState,
  comment: CommentExportRecord,
): ReviewSessionState {
  return {
    ...state,
    annotationsByFile: updateReviewAnnotations(
      state.annotationsByFile,
      comment.filePath,
      (current) =>
        current.map((annotation) => {
          const { metadata } = annotation;
          if (metadata.id !== comment.id) return annotation;
          // Keep an inline draft open. Cancel must restore the latest saved note.
          const patch =
            metadata.kind === "comment-form"
              ? { previousBody: comment.body, previousIntent: comment.intent }
              : { body: comment.body, intent: comment.intent };
          return { ...annotation, metadata: { ...metadata, ...patch } };
        }),
    ),
    commentExports: upsertComment(state.commentExports, comment),
  };
}

export function deleteReviewComment(state: ReviewSessionState, id: string): ReviewSessionState {
  let annotationsByFile = state.annotationsByFile;
  for (const [path, annotations] of Object.entries(state.annotationsByFile)) {
    if (!annotations.some((annotation) => annotation.metadata.id === id)) continue;
    annotationsByFile = updateReviewAnnotations(annotationsByFile, path, (current) =>
      current.filter((annotation) => annotation.metadata.id !== id),
    );
  }
  return {
    ...state,
    annotationsByFile,
    commentExports: state.commentExports.filter((comment) => comment.id !== id),
  };
}

function upsertComment(
  comments: readonly CommentExportRecord[],
  comment: CommentExportRecord,
): CommentExportRecord[] {
  const index = comments.findIndex((item) => item.id === comment.id);
  if (index === -1) return [...comments, comment];
  const next = [...comments];
  next[index] = comment;
  return next;
}

export function reconcileCommentAnchors(
  comments: readonly CommentExportRecord[],
  fileDiffs: Readonly<Record<string, FileDiffMetadata>>,
  snapshotId: string,
): CommentExportRecord[] {
  let changed = false;
  const next = comments.map((comment) => {
    if (comment.status !== "stale") return comment;
    const fileDiff = fileDiffs[comment.filePath];
    if (fileDiff == null) return comment;
    if (comment.scope === "file") {
      changed = true;
      return { ...comment, snapshotId, status: "open" as const };
    }
    const target = comment.contextLines.find((line) => line.target)?.content.trimEnd();
    if (target == null) return comment;
    const matches = findMatchingLines(fileDiff, comment.side, target);
    if (matches.length === 1) {
      changed = true;
      return { ...comment, lineNumber: matches[0]!, snapshotId, status: "open" as const };
    }
    if (matches.length === 0) {
      changed = true;
      return { ...comment, snapshotId, status: "resolved" as const };
    }
    return comment;
  });
  return changed ? next : (comments as CommentExportRecord[]);
}

export function reconcileAnnotationsToComments(
  annotationsByFile: Readonly<Record<string, ReviewAnnotation[]>>,
  comments: readonly CommentExportRecord[],
): Record<string, ReviewAnnotation[]> {
  const anchors = new Map(comments.map((comment) => [comment.id, comment]));
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(annotationsByFile).map(([path, annotations]) => [
      path,
      annotations.map((annotation) => {
        const anchor = anchors.get(annotation.metadata.id);
        if (
          anchor == null ||
          (anchor.lineNumber === annotation.lineNumber && anchor.side === annotation.side)
        ) {
          return annotation;
        }
        changed = true;
        return { ...annotation, lineNumber: anchor.lineNumber, side: anchor.side };
      }),
    ]),
  );
  return changed ? next : (annotationsByFile as Record<string, ReviewAnnotation[]>);
}

function findMatchingLines(
  fileDiff: FileDiffMetadata,
  side: AnnotationSide,
  target: string,
): number[] {
  const source = side === "additions" ? fileDiff.additionLines : fileDiff.deletionLines;
  const matches: number[] = [];
  if (!fileDiff.isPartial) {
    source.forEach((line, index) => {
      if (line.replace(/\r?\n$/, "").trimEnd() === target) matches.push(index + 1);
    });
    return matches;
  }
  for (const hunk of fileDiff.hunks) {
    const start = side === "additions" ? hunk.additionStart : hunk.deletionStart;
    const count = side === "additions" ? hunk.additionCount : hunk.deletionCount;
    const lineIndex = side === "additions" ? hunk.additionLineIndex : hunk.deletionLineIndex;
    for (let offset = 0; offset < count; offset += 1) {
      if (source[lineIndex + offset]?.replace(/\r?\n$/, "").trimEnd() === target) {
        matches.push(start + offset);
      }
    }
  }
  return matches;
}

function normalizeCurrentPaths(
  current: ReviewSessionState,
  files: readonly ReviewSessionFile[],
): ReviewSessionState {
  const paths = new Set(files.map((file) => file.path));
  return {
    ...current,
    collapsedPaths: current.collapsedPaths.filter((path) => paths.has(path)),
    fileCommentDrafts: Object.fromEntries(
      Object.entries(current.fileCommentDrafts).filter(([path]) => paths.has(path)),
    ),
    selectedPath:
      current.selectedPath != null && paths.has(current.selectedPath)
        ? current.selectedPath
        : (files[0]?.path ?? null),
    viewedPaths: current.viewedPaths.filter((path) => paths.has(path)),
  };
}

function buildFileIdentities(files: readonly ReviewSessionFile[]): Record<string, string> {
  return Object.fromEntries(files.map((file) => [file.path, file.diffId]));
}

function uniqueExistingPaths(
  values: readonly string[],
  files: readonly ReviewSessionFile[],
): string[] {
  const paths = new Set(files.map((file) => file.path));
  return sortedStrings(new Set(values.filter((path) => paths.has(path))));
}

function sanitizeStringRecord(value: unknown): Record<string, string> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function sanitizeReviewSummary(value: unknown): ReviewSummary | null {
  if (value == null || typeof value !== "object") return null;
  const { body, snapshotId } = value as Partial<ReviewSummary>;
  return typeof body === "string" && body.length > 0 && typeof snapshotId === "string"
    ? { body, snapshotId }
    : null;
}

function sanitizeAnnotations(value: unknown): Record<string, ReviewAnnotation[]> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, ReviewAnnotation[]> = {};
  for (const [path, annotations] of Object.entries(value)) {
    if (!Array.isArray(annotations)) continue;
    const valid = annotations.filter(isReviewAnnotation).map((annotation) => ({
      ...annotation,
      metadata: {
        ...annotation.metadata,
        intent: parseNoteIntent(annotation.metadata.intent),
        previousIntent: parseNoteIntent(annotation.metadata.previousIntent),
      },
    }));
    if (valid.length > 0) result[path] = valid;
  }
  return result;
}

function isReviewAnnotation(value: unknown): value is ReviewAnnotation {
  if (value == null || typeof value !== "object") return false;
  const candidate = value as Partial<ReviewAnnotation>;
  const metadata = candidate.metadata as Partial<ReviewAnnotationMetadata> | undefined;
  return (
    (candidate.side === "additions" || candidate.side === "deletions") &&
    typeof candidate.lineNumber === "number" &&
    metadata != null &&
    typeof metadata.id === "string" &&
    typeof metadata.body === "string" &&
    (metadata.kind === "comment" || metadata.kind === "comment-form")
  );
}

function sanitizeCommentExports(value: unknown): CommentExportRecord[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is CommentExportRecord => {
      if (item == null || typeof item !== "object") return false;
      const candidate = item as Partial<CommentExportRecord>;
      return (
        typeof candidate.id === "string" &&
        typeof candidate.body === "string" &&
        typeof candidate.filePath === "string" &&
        typeof candidate.lineNumber === "number" &&
        (candidate.side === "additions" || candidate.side === "deletions") &&
        Array.isArray(candidate.contextLines)
      );
    })
    .map(({ intent: rawIntent, ...comment }) => {
      // Notes saved before labels existed, or with an unknown label, stay unlabelled.
      const intent = parseNoteIntent(rawIntent);
      return intent ? { ...comment, intent } : comment;
    });
}
