import { join, relative, sep } from "node:path";
import type { NewFiles } from "./protocol.js";

/** Enough names to recognize the work without filling the terminal or sidebar. */
const NAMED_PATHS = 10;

/** Describes untracked files, given relative to the repository root, or nothing when there are none. */
export function describeNewFiles(
  repoRoot: string,
  currentDirectory: string,
  untracked: readonly string[],
): NewFiles | undefined {
  if (untracked.length === 0) return undefined;
  const paths = untracked.slice(0, NAMED_PATHS);
  const pathspecs = paths.map((path) =>
    shellQuote(literalPathspec(relative(currentDirectory, join(repoRoot, path)))),
  );
  return {
    count: untracked.length,
    paths,
    command: `git add -N -- ${pathspecs.join(" ")}`,
  };
}

export function formatNewFiles({ command, count, paths }: NewFiles): string {
  const unnamed = count - paths.length;
  const included = unnamed > 0 ? `the first ${paths.length}` : count === 1 ? "it" : "them";
  return [
    `${count} new ${count === 1 ? "file is" : "files are"} not in this diff:`,
    ...paths.map((path) => `  ${escapeControls(path)}`),
    ...(unnamed > 0 ? [`  and ${unnamed} more`] : []),
    `To include ${included}, run:`,
    `  ${command}`,
  ].join("\n");
}

/** Git would read app/[id].ts as a pattern and a leading colon as pathspec magic. */
function literalPathspec(path: string): string {
  const gitPath = path.split(sep).join("/");
  return /^:|[*?[\\]/.test(gitPath) ? `:(literal)${gitPath}` : gitPath;
}

function shellQuote(value: string): string {
  if (/^[\w./,:@+-]+$/.test(value)) return value;
  if (escapeControls(value) === value) return `'${value.replaceAll("'", "'\\''")}'`;
  // Only $'…' can spell control characters.
  return `$'${escapeControls(value.replace(/[\\']/g, "\\$&"))}'`;
}

/** A file name must not be able to move the cursor, recolor the terminal or reorder the text. */
function escapeControls(value: string): string {
  return value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (character) =>
    [...Buffer.from(character)].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join(""),
  );
}
