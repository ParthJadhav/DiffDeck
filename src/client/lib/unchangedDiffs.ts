import type { FileDiffMetadata } from "@pierre/diffs";
import type { SessionPayload } from "../../server/protocol.js";

/**
 * The loaded diffs a new session would only send again. A diff is matched by
 * its own cache key, the hash of the file's patch, rather than by the session
 * it was requested under.
 */
export function keepUnchangedDiffs(
  loaded: ReadonlyMap<string, FileDiffMetadata>,
  session: Pick<SessionPayload, "diffArgs" | "files">,
): Map<string, FileDiffMetadata> {
  const diffIds = new Map(session.files.map((file) => [file.path, file.diffId]));
  return new Map(
    [...loaded].filter(([path, fileDiff]) => {
      if (fileDiff.cacheKey == null || fileDiff.cacheKey !== diffIds.get(path)) return false;
      // Mode changes and pure renames have no blob hashes in their patch, so
      // the same key can stand for different contents.
      if (fileDiff.hunks.length === 0) return false;
      // The server adds full contents only to a plain `git diff`. A partial diff
      // there means that failed, and asking again may succeed.
      return !(fileDiff.isPartial && session.diffArgs.length === 0);
    }),
  );
}
