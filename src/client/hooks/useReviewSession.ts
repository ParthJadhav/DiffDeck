import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CommentExportRecord } from "../lib/commentExport.js";
import {
  createReviewSession,
  createReviewSessionIdentity,
  deleteReviewComment,
  mergeReviewSession,
  removeReviewComments,
  parseReviewSession,
  reconcileReviewSession,
  reconcileCommentAnchors,
  reconcileAnnotationsToComments,
  saveReviewComment,
  serializeReviewSession,
  editInlineDrafts,
  reviewAnnotations,
  savedAnnotations,
  updateReviewComment,
  updateReviewPathSet,
  type ReviewAnnotation,
  type NoteDraft,
  type FileOrder,
  type FileViewMode,
  type ReviewMode,
  type ReviewSurface,
  type ReviewSessionSnapshot,
  type ReviewSessionState,
} from "../lib/reviewSession.js";
import type { ReviewFilters } from "../lib/fileFilters.js";
import type { UncheckedNotes } from "../lib/noteChecks.js";

export interface UseReviewSessionResult {
  state: ReviewSessionState;
  /** The latest save did not reach browser storage; the review is only in memory. */
  saveFailed: boolean;
  annotationsByFile: Record<string, ReviewAnnotation[]>;
  collapsedPaths: ReadonlySet<string>;
  viewedPaths: ReadonlySet<string>;
  clearComments: () => void;
  deleteComment: (id: string) => void;
  setCollapsed: (path: string, value: boolean) => void;
  setFilters: (filters: ReviewFilters) => void;
  setFileCommentDraft: (path: string, draft: NoteDraft) => void;
  setFileOrder: (order: FileOrder) => void;
  setFileViewMode: (mode: FileViewMode) => void;
  setReviewMode: (mode: ReviewMode) => void;
  setReviewSurface: (surface: ReviewSurface) => void;
  /** Saves the overall summary for the current snapshot; blank clears it. */
  setReviewSummary: (body: string) => void;
  setSelectedPath: (path: string | null) => void;
  setViewed: (path: string, value: boolean) => void;
  /** Unchecked notes stay, because their saved status is not confirmed. */
  removeCommentsByStatus: (status: "resolved" | "stale", unchecked?: UncheckedNotes) => void;
  resetReview: () => void;
  updateAnnotations: (
    path: string,
    updater: (current: ReviewAnnotation[]) => ReviewAnnotation[],
  ) => void;
  /** Saves a submitted note as open on the current snapshot. */
  saveComment: (comment: CommentExportRecord) => void;
  updateComment: (comment: CommentExportRecord) => void;
}

export function useReviewSession(
  snapshot: ReviewSessionSnapshot,
  autoCollapsedPaths: readonly string[],
  fileDiffs: Parameters<typeof reconcileCommentAnchors>[1],
  preferredSelectedPath?: string | null,
): UseReviewSessionResult {
  const identity = useMemo(() => createReviewSessionIdentity(snapshot), [snapshot]);
  const snapshotRef = useRef(snapshot);
  const autoCollapsedRef = useRef(autoCollapsedPaths);

  useEffect(() => {
    snapshotRef.current = snapshot;
    autoCollapsedRef.current = autoCollapsedPaths;
  }, [autoCollapsedPaths, snapshot]);

  const [state, setState] = useState<ReviewSessionState>(() =>
    readStoredSession(identity, snapshot, autoCollapsedPaths, preferredSelectedPath),
  );
  const [saveFailed, setSaveFailed] = useState(() => false);
  // What this tab last read from or wrote to storage; saves add only later changes.
  const savedRef = useRef(state);

  useEffect(() => {
    if (savedRef.current.identity !== identity) {
      savedRef.current = readStoredSession(identity, snapshotRef.current, autoCollapsedRef.current);
      setState(savedRef.current);
      return;
    }
    setState((current) =>
      reconcileReviewSession(current, snapshotRef.current, autoCollapsedRef.current),
    );
  }, [identity, snapshot.snapshotId]);

  useEffect(() => {
    if (typeof window === "undefined" || state.identity !== identity) return;
    // The effect above is about to move this state to the new snapshot.
    if (state.snapshotId !== snapshotRef.current.snapshotId) return;
    try {
      // Another tab may have saved since; add this tab's changes to its work.
      const stored = window.localStorage.getItem(identity);
      const next = mergeReviewSession(stored, savedRef.current, state, snapshotRef.current);
      window.localStorage.setItem(identity, serializeReviewSession(next));
      savedRef.current = state;
      setSaveFailed(false);
    } catch {
      // Review state remains usable in memory if storage is unavailable or full.
      setSaveFailed(true);
    }
  }, [identity, state]);

  useEffect(() => {
    setState((current) => {
      const commentExports = reconcileCommentAnchors(
        current.commentExports,
        fileDiffs,
        snapshot.snapshotId,
      );
      if (commentExports === current.commentExports) return current;
      return {
        ...current,
        inlineDrafts: reconcileAnnotationsToComments(current.inlineDrafts, commentExports),
        commentExports,
      };
    });
  }, [fileDiffs, snapshot.snapshotId]);

  const collapsedPaths = useMemo(() => new Set(state.collapsedPaths), [state.collapsedPaths]);
  const viewedPaths = useMemo(() => new Set(state.viewedPaths), [state.viewedPaths]);

  const setSelectedPath = useCallback((path: string | null) => {
    setState((current) =>
      current.selectedPath === path ? current : { ...current, selectedPath: path },
    );
  }, []);

  const setCollapsed = useCallback((path: string, value: boolean) => {
    setState((current) => ({
      ...current,
      collapsedPaths: updateReviewPathSet(current.collapsedPaths, path, value),
    }));
  }, []);

  const setViewed = useCallback((path: string, value: boolean) => {
    setState((current) => ({
      ...current,
      viewedPaths: updateReviewPathSet(current.viewedPaths, path, value),
    }));
  }, []);

  const updateAnnotations = useCallback(
    (path: string, updater: (current: ReviewAnnotation[]) => ReviewAnnotation[]) => {
      setState((current) => editInlineDrafts(current, path, updater));
    },
    [],
  );

  const saveComment = useCallback((comment: CommentExportRecord) => {
    setState((current) =>
      saveReviewComment(current, {
        ...comment,
        snapshotId: snapshotRef.current.snapshotId,
        status: "open",
      }),
    );
  }, []);

  const updateComment = useCallback((comment: CommentExportRecord) => {
    setState((current) => updateReviewComment(current, comment));
  }, []);

  const deleteComment = useCallback((id: string) => {
    setState((current) => deleteReviewComment(current, id));
  }, []);

  const clearComments = useCallback(() => {
    // Count notes from other tabs as seen, so the save removes them and their edits too.
    const { commentExports } = readStoredSession(
      savedRef.current.identity,
      snapshotRef.current,
      autoCollapsedRef.current,
    );
    savedRef.current = { ...savedRef.current, commentExports };
    setState((current) =>
      removeReviewComments(
        current,
        new Set([...commentExports, ...current.commentExports].map((comment) => comment.id)),
      ),
    );
  }, []);

  const removeCommentsByStatus = useCallback(
    (status: "resolved" | "stale", unchecked?: UncheckedNotes) => {
      setState((current) => {
        const removedIds = new Set<string>();
        for (const comment of current.commentExports) {
          if (comment.status === status && !unchecked?.has(comment.id)) {
            removedIds.add(comment.id);
          }
        }
        return removeReviewComments(current, removedIds);
      });
    },
    [],
  );

  const resetReview = useCallback(() => {
    // Count work from other tabs as seen, so the save removes it too.
    savedRef.current = readStoredSession(
      savedRef.current.identity,
      snapshotRef.current,
      autoCollapsedRef.current,
    );
    setState(createReviewSession(snapshotRef.current, autoCollapsedRef.current));
  }, []);

  const setFilters = useCallback((filters: ReviewFilters) => {
    setState((current) => ({ ...current, filters }));
  }, []);

  const setFileCommentDraft = useCallback((path: string, draft: NoteDraft) => {
    setState((current) => {
      const next = { ...current.fileCommentDrafts };
      if (draft.body.length === 0 && !draft.intent) delete next[path];
      else next[path] = draft;
      return { ...current, fileCommentDrafts: next };
    });
  }, []);

  const setFileOrder = useCallback((fileOrder: FileOrder) => {
    setState((current) => (current.fileOrder === fileOrder ? current : { ...current, fileOrder }));
  }, []);

  const setFileViewMode = useCallback((fileViewMode: FileViewMode) => {
    setState((current) =>
      current.fileViewMode === fileViewMode ? current : { ...current, fileViewMode },
    );
  }, []);

  const setReviewMode = useCallback((reviewMode: ReviewMode) => {
    setState((current) =>
      current.reviewMode === reviewMode ? current : { ...current, reviewMode },
    );
  }, []);

  const setReviewSurface = useCallback((reviewSurface: ReviewSurface) => {
    setState((current) =>
      current.reviewSurface === reviewSurface ? current : { ...current, reviewSurface },
    );
  }, []);

  const setReviewSummary = useCallback((body: string) => {
    setState((current) => ({
      ...current,
      reviewSummary:
        body.length === 0 ? null : { body, snapshotId: snapshotRef.current.snapshotId },
    }));
  }, []);

  const { inlineDrafts, commentExports } = state;
  const saved = useMemo(() => savedAnnotations(commentExports), [commentExports]);
  const annotationsByFile = useMemo(
    () => reviewAnnotations({ inlineDrafts, commentExports }, saved),
    [inlineDrafts, commentExports, saved],
  );
  return {
    state,
    saveFailed,
    annotationsByFile,
    collapsedPaths,
    viewedPaths,
    clearComments,
    deleteComment,
    removeCommentsByStatus,
    resetReview,
    setCollapsed,
    setFilters,
    setFileCommentDraft,
    setFileOrder,
    setFileViewMode,
    setReviewMode,
    setReviewSummary,
    setReviewSurface,
    setSelectedPath,
    setViewed,
    updateAnnotations,
    saveComment,
    updateComment,
  };
}

function readStoredSession(
  identity: string,
  snapshot: ReviewSessionSnapshot,
  autoCollapsedPaths: readonly string[],
  preferredSelectedPath?: string | null,
): ReviewSessionState {
  if (typeof window === "undefined") return createReviewSession(snapshot, autoCollapsedPaths);
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(identity);
  } catch {
    // Treat inaccessible storage like an empty session.
  }
  const parsed = parseReviewSession(raw, snapshot, autoCollapsedPaths);
  return preferredSelectedPath != null &&
    snapshot.files.some((file) => file.path === preferredSelectedPath)
    ? { ...parsed, selectedPath: preferredSelectedPath }
    : parsed;
}
