import { getFiletypeFromFileName } from "@pierre/diffs";
import type { DiffFileSummary } from "../../server/protocol.js";
import { highlighterLangs } from "./constants.js";

/** Other languages load on demand when the first file using them is highlighted. */
export function languagesToPreload(
  files: readonly Pick<DiffFileSummary, "path" | "prevPath" | "isBinary" | "isUndecidedConflict">[],
) {
  const used = new Set<string>();
  for (const { path, prevPath, isBinary, isUndecidedConflict } of files) {
    if (isBinary || isUndecidedConflict) continue;
    used.add(getFiletypeFromFileName(path));
    if (prevPath != null) used.add(getFiletypeFromFileName(prevPath));
  }
  return highlighterLangs.filter((language) => used.has(language));
}
