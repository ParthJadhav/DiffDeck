import { useCallback, useRef, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs/react";
import type { SessionPayload } from "../../server/protocol.js";
import { api } from "../lib/api.js";
import { keepUnchangedDiffs } from "../lib/unchangedDiffs.js";

export interface UseFileDiffResult {
  fileDiffs: Record<string, FileDiffMetadata>;
  fileDiffErrors: Record<string, string>;
  requestPath: (path: string, priority?: "selected") => void;
  reset: (session: SessionPayload) => void;
  retryPath: (path: string) => void;
}

// On very large diffs the IntersectionObserver in DiffWorkspace can enqueue
// thousands of requestPath calls in a tight burst (one per file card mounted).
// Browsers cap the number of parallel fetches to a single origin and start
// returning ERR_INSUFFICIENT_RESOURCES once the queue overflows, so we run our
// own queue with a fixed concurrency to keep the network layer healthy.
const MAX_INFLIGHT = 8;

export function useFileDiff(): UseFileDiffResult {
  const [fileDiffs, setFileDiffs] = useState<Record<string, FileDiffMetadata>>({});
  const [fileDiffErrors, setFileDiffErrors] = useState<Record<string, string>>({});
  const inflightRef = useRef<Set<string>>(new Set());
  const loadedRef = useRef<Map<string, FileDiffMetadata>>(new Map());
  // Keep background requests in insertion order. A jump promotes just the
  // latest selection, even if that path was already queued by the scroller.
  const queueRef = useRef(new Set<string>());
  const selectedRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  const controllersRef = useRef<Map<string, AbortController>>(new Map());

  const dispatchNext = useCallback(() => {
    while (inflightRef.current.size < MAX_INFLIGHT && queueRef.current.size > 0) {
      const path = selectedRef.current ?? queueRef.current.values().next().value;
      selectedRef.current = null;
      if (path == null) return;
      queueRef.current.delete(path);
      if (loadedRef.current.has(path) || inflightRef.current.has(path)) continue;
      inflightRef.current.add(path);
      const controller = new AbortController();
      controllersRef.current.set(path, controller);
      const generation = generationRef.current;
      void api
        .fileDiff(path, controller.signal)
        .then((fileDiff) => {
          if (generationRef.current !== generation) return;
          loadedRef.current.set(path, fileDiff);
          setFileDiffs((current) => ({ ...current, [path]: fileDiff }));
          setFileDiffErrors((current) => {
            if (!(path in current)) return current;
            const { [path]: _removed, ...rest } = current;
            return rest;
          });
        })
        .catch((requestError) => {
          if (generationRef.current !== generation) return;
          if (requestError instanceof DOMException && requestError.name === "AbortError") return;
          setFileDiffErrors((current) => ({
            ...current,
            [path]: requestError instanceof Error ? requestError.message : String(requestError),
          }));
        })
        .finally(() => {
          // A reset may already have started a new request for this path.
          if (generationRef.current !== generation) return;
          controllersRef.current.delete(path);
          inflightRef.current.delete(path);
          dispatchNext();
        });
    }
  }, []);

  const requestPath = useCallback(
    (path: string, priority?: "selected") => {
      if (path == null) return;
      const pending = !loadedRef.current.has(path) && !inflightRef.current.has(path);
      if (priority === "selected") selectedRef.current = pending ? path : null;
      if (!pending) return;
      queueRef.current.add(path);
      dispatchNext();
    },
    [dispatchNext],
  );

  const reset = useCallback((session: SessionPayload) => {
    generationRef.current += 1;
    for (const controller of controllersRef.current.values()) controller.abort();
    controllersRef.current.clear();
    inflightRef.current.clear();
    loadedRef.current = keepUnchangedDiffs(loadedRef.current, session);
    queueRef.current.clear();
    selectedRef.current = null;
    setFileDiffs(Object.fromEntries(loadedRef.current));
    setFileDiffErrors({});
  }, []);

  const retryPath = useCallback(
    (path: string) => {
      loadedRef.current.delete(path);
      setFileDiffErrors((current) => {
        if (!(path in current)) return current;
        const { [path]: _removed, ...rest } = current;
        return rest;
      });
      requestPath(path, "selected");
    },
    [requestPath],
  );

  return { fileDiffErrors, fileDiffs, requestPath, reset, retryPath };
}
