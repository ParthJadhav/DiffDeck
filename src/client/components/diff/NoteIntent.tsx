import { cn } from "../../lib/cn.js";
import { NOTE_INTENTS, type NoteIntent } from "../../lib/commentExport.js";
import { Button } from "../ui/button.js";

const intentLabels: Record<NoteIntent, { description: string; label: string }> = {
  blocking: { description: "Must be fixed before merging", label: "Blocking" },
  fyi: { description: "Context only; no change needed", label: "FYI" },
  nit: { description: "Optional suggestion", label: "Nit" },
};

/** A note's label, shown only when the reviewer chose one. */
export function NoteIntentBadge({ intent }: { intent?: NoteIntent }) {
  if (intent == null) return null;
  return (
    <span
      data-intent={intent}
      title={intentLabels[intent].description}
      className={cn(
        "rounded px-1 py-px text-[9.5px] font-semibold uppercase leading-none",
        intent === "blocking"
          ? "bg-destructive/10 text-destructive"
          : "bg-muted text-muted-foreground",
      )}
    >
      {intentLabels[intent].label}
    </span>
  );
}

/** Optional label for a note; pressing the chosen label again clears it. */
export function NoteIntentPicker({
  intent,
  onChange,
}: {
  intent?: NoteIntent;
  onChange: (intent: NoteIntent | undefined) => void;
}) {
  return (
    <div role="group" aria-label="Note label" className="flex items-center gap-0.5">
      {NOTE_INTENTS.map((option) => (
        <Button
          key={option}
          type="button"
          size="xs"
          variant={intent === option ? "secondary" : "ghost"}
          aria-pressed={intent === option}
          title={intentLabels[option].description}
          className={cn(
            "h-6 px-1.5 font-sans text-[11px]",
            intent !== option && "text-muted-foreground",
            intent === option && option === "blocking" && "text-destructive",
          )}
          onClick={() => onChange(intent === option ? undefined : option)}
        >
          {intentLabels[option].label}
        </Button>
      ))}
    </div>
  );
}
