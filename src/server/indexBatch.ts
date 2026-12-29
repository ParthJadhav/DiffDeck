import { spawnSync } from "node:child_process";

type IndexEntry = { path: string; objectId: string };

export function readIndexBatch(repoRoot: string, entries: IndexEntry[]): Map<string, string> {
  // --batch reads one revision per line. Leave unusual paths and patches
  // without an object ID to the existing per-file read.
  const requests = entries.filter(
    ({ path, objectId }) => !/[\r\n]/.test(path) && /^[0-9a-f]{4,64}$/.test(objectId),
  );
  if (requests.length < 2) return new Map();
  const result = spawnSync("git", ["-C", repoRoot, "cat-file", "--batch"], {
    input: requests.map(({ path }) => `:${path}\n`).join(""),
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return new Map();
  return parseIndexBatch(requests, result.stdout) ?? new Map();
}

/** Discard the whole batch if a record is malformed or comes back out of order. */
export function parseIndexBatch(
  requests: readonly IndexEntry[],
  output: Buffer,
): Map<string, string> | null {
  const contents = new Map<string, string>();
  let offset = 0;
  for (const { path, objectId } of requests) {
    const newline = output.indexOf(10, offset);
    if (newline < 0) return null;
    const header = output.toString("utf8", offset, newline);
    offset = newline + 1;
    if (header === `:${path} missing`) continue;
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) blob (\d+)$/.exec(header);
    // The patch can abbreviate the ID. cat-file returns the full ID.
    if (!match || !match[1].startsWith(objectId)) return null;
    // Sizes are in bytes, so decode the blob only after checking its boundary.
    const end = offset + Number(match[2]);
    if (output[end] !== 10) return null;
    contents.set(path, output.toString("utf8", offset, end));
    offset = end + 1;
  }
  return offset === output.length ? contents : null;
}
