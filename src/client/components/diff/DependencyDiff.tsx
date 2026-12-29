import { useMemo, useState } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { Virtuoso } from "react-virtuoso";
import { cn } from "../../lib/cn.js";
import { summarizeDependencyDiff } from "../../lib/dependencyDiff.js";
import type { DependencyChange } from "../../lib/dependencyDiff.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";

export function DependencyDiff({
  fileDiff,
  header,
  source,
}: {
  fileDiff: FileDiffMetadata;
  header: React.ReactNode;
  source: React.ReactNode;
}) {
  const [sourceChoice, setSourceChoice] = useState<boolean | null>(null);
  const changes = useMemo(() => summarizeDependencyDiff(fileDiff), [fileDiff]);
  const showSource = sourceChoice ?? changes.length === 0;
  return (
    <>
      {header}
      <section
        aria-label={showSource ? undefined : `Dependency changes for ${fileDiff.name}`}
        className={showSource ? undefined : "pb-3"}
      >
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 px-3 pt-3",
            showSource ? "border-b border-border pb-3" : "pb-2",
          )}
        >
          <p className="flex-1 text-xs font-semibold">
            Dependency changes{" "}
            <span className="font-normal text-muted-foreground">
              ({changes.length.toLocaleString()})
            </span>
          </p>
          <Button
            variant="outline"
            onClick={() => setSourceChoice(!showSource)}
            className="ml-auto h-auto min-h-7 w-[15em] max-w-full self-start whitespace-normal py-0 text-xs"
          >
            {showSource ? "Show package summary" : "Show source diff"}
          </Button>
        </div>
        {showSource ? (
          source
        ) : changes.length === 0 ? (
          <p className="mx-3 rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            No package version changes could be extracted. Use the source diff for this file.
          </p>
        ) : (
          <div className="px-3">
            <Virtuoso
              aria-label="Dependency change list"
              data={changes}
              computeItemKey={(_index, change) =>
                JSON.stringify([change.name, change.oldVersion, change.newVersion])
              }
              itemContent={(_index, change) => <DependencyChangeRow change={change} />}
              style={{ height: Math.min(560, Math.max(36, changes.length * 36)) }}
              className="overflow-hidden rounded-md border border-border"
            />
          </div>
        )}
      </section>
    </>
  );
}

function DependencyChangeRow({ change }: { change: DependencyChange }) {
  return (
    <div className="grid min-h-9 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 border-b border-border px-3 py-2 text-xs last:border-b-0">
      <span className="truncate font-mono">{change.name}</span>
      <span className="font-mono text-muted-foreground">
        {change.oldVersion ?? "—"} → {change.newVersion ?? "—"}
      </span>
      <Badge
        variant={change.type === "removed" || change.type === "downgraded" ? "outline" : "success"}
      >
        {change.type}
      </Badge>
    </div>
  );
}
