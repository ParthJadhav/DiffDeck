import type { DiffCommit } from "../../server/protocol.js";
import { unwrapProse } from "../lib/strings.js";

const commitDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : commitDate.format(date);
}

/**
 * What the author said the change is for, before the reviewer reads how it
 * was done: every commit in the reviewed range, oldest first, with its full
 * message. Read-only by design; the diff stays the place where review happens.
 */
export function CommitList({ commits }: { commits: readonly DiffCommit[] }) {
  return (
    <ol aria-label="Commits in this diff" className="h-full space-y-1.5 overflow-y-auto p-2">
      {commits.map((commit) => (
        <li
          key={commit.sha}
          className="rounded-md border border-border bg-background px-2.5 py-2 text-[12px] leading-[1.45]"
        >
          <p className="break-words font-medium text-foreground">{commit.subject}</p>
          <p className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
            <span className="font-mono" title={commit.sha} translate="no">
              {commit.sha.slice(0, 7)}
            </span>
            {" · "}
            {commit.author}
            {" · "}
            <time dateTime={commit.date}>{formatDate(commit.date)}</time>
          </p>
          {commit.body !== "" ? (
            <p className="mt-1.5 whitespace-pre-wrap break-words text-[11.5px] text-muted-foreground">
              {unwrapProse(commit.body)}
            </p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}
