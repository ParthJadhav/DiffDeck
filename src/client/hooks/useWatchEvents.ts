import { useEffect, useEffectEvent } from "react";
import { toast } from "sonner";
import { api } from "../lib/api.js";
import { isTextEntryActive } from "../lib/keyboard.js";
import type { SnapshotEvent } from "../../server/protocol.js";

interface WatchEventsOptions {
  autoRefresh: boolean;
  enabled: boolean;
  onReload: () => void;
  /** The snapshot on screen. */
  snapshotId: string;
}

/**
 * Follows repository changes over one connection for the whole session. The
 * server names its current snapshot in "ready" each time the browser connects,
 * so a change made while disconnected is noticed then instead of being lost.
 */
export function useWatchEvents({
  autoRefresh,
  enabled,
  onReload,
  snapshotId,
}: WatchEventsOptions): void {
  const handleSnapshot = useEffectEvent((event: MessageEvent<string>) => {
    const current = JSON.parse(event.data) as Pick<SnapshotEvent, "snapshotId">;
    if (current.snapshotId === snapshotId) return;
    const editingComment =
      document.querySelector(".app-comment-textarea, dialog[open] textarea") != null ||
      isTextEntryActive();
    if (autoRefresh && !editingComment) {
      onReload();
      toast.success("Diff refreshed after a repository change.");
    } else {
      toast("Repository changes detected", {
        action: { label: "Refresh", onClick: onReload },
        description: "Your current draft is preserved until you choose to refresh.",
        duration: 10_000,
      });
    }
  });

  useEffect(() => {
    if (!enabled) return;
    const source = new EventSource(api.eventsUrl());
    const receive = (event: MessageEvent<string>) => handleSnapshot(event);
    const handleError = () => toast.error("Diff watch connection was interrupted.");
    source.addEventListener("ready", receive);
    source.addEventListener("snapshot", receive);
    source.addEventListener("error", handleError);
    return () => {
      source.removeEventListener("ready", receive);
      source.removeEventListener("snapshot", receive);
      source.removeEventListener("error", handleError);
      source.close();
    };
  }, [enabled]);
}
