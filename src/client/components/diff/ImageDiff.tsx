import { useEffect, useMemo, useState } from "react";
import { Columns2, Layers3, PanelLeftClose } from "lucide-react";
import type { DiffFileSummary, ImageSideName, ImageSidePayload } from "../../../server/protocol.js";
import { api, ApiError } from "../../lib/api.js";

type Mode = "side-by-side" | "overlay" | "swipe";
type ImageSide = ImageSidePayload;

<<<<<<< HEAD
export function ImageDiff({ path, gitStatus }: Pick<DiffFileSummary, "path" | "gitStatus">) {
||||||| 9004741
export function ImageDiff({ path }: { path: string }) {
=======
export function ImageDiff({
  gitStatus,
  path,
}: {
  gitStatus: DiffFileSummary["gitStatus"];
  path: string;
}) {
>>>>>>> efa33794bdb657135e5ea04a411d34ef5db59c5b
  const [mode, setMode] = useState<Mode>("side-by-side");
  const [swipe, setSwipe] = useState(50);
  const [sides, setSides] = useState<{ old: ImageSide | null; new: ImageSide | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadImages = async () => {
      try {
        const [oldSide, newSide] = await Promise.all([
          gitStatus === "added" ? null : loadSide(path, "old"),
          gitStatus === "deleted" ? null : loadSide(path, "new"),
        ]);
        if (!cancelled) setSides({ old: oldSide, new: newSide });
      } catch (reason) {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      }
    };
    void loadImages();
    return () => {
      cancelled = true;
    };
  }, [path, gitStatus]);

  const both = sides?.old != null && sides.new != null;
  const activeMode = both ? mode : "side-by-side";
  const oldUrl = useMemo(() => toDataUrl(sides?.old ?? null), [sides?.old]);
  const newUrl = useMemo(() => toDataUrl(sides?.new ?? null), [sides?.new]);

  if (error != null)
    return (
      <div role="alert" className="p-4 text-xs text-destructive">
        {error}
      </div>
    );
  if (sides == null)
    return (
      <output aria-busy="true" className="block p-4 text-xs text-muted-foreground">
        Loading image comparison…
      </output>
    );
  if (sides.old == null && sides.new == null)
    return (
      <div role="note" className="p-4 text-xs text-muted-foreground">
        Neither image side is available.
      </div>
    );

  // A deleted or new image has one side by definition. A modified file with one
  // unreadable side still shows both, so the gap is explained.
  const oneSided =
    !both && (gitStatus === "deleted" || gitStatus === "added" || gitStatus === "untracked");

  return (
    <section aria-label={`Image diff for ${path}`} className="space-y-3 p-3">
      {both ? (
        <div
          className="app-image-mode-switch app-segmented inline-flex rounded-md p-0.5 text-[11px] font-medium"
          role="group"
          aria-label="Image comparison mode"
        >
          <ModeButton
            active={activeMode === "side-by-side"}
            onClick={() => setMode("side-by-side")}
            icon={<Columns2 />}
            label="Side by side"
          >
            Split
          </ModeButton>
          <ModeButton
            active={activeMode === "overlay"}
            onClick={() => setMode("overlay")}
            icon={<Layers3 />}
            label="Overlay"
          >
            Overlay
          </ModeButton>
          <ModeButton
            active={activeMode === "swipe"}
            onClick={() => setMode("swipe")}
            icon={<PanelLeftClose />}
            label="Swipe"
          >
            Swipe
          </ModeButton>
        </div>
      ) : null}
      {oneSided ? (
        sides.old != null ? (
          <ImagePanel caption="Deleted" label="Before" side={sides.old} url={oldUrl} />
        ) : (
          <ImagePanel caption="Added" label="After" side={sides.new} url={newUrl} />
        )
      ) : activeMode === "side-by-side" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <ImagePanel label="Before" side={sides.old} url={oldUrl} />
          <ImagePanel label="After" side={sides.new} url={newUrl} />
        </div>
      ) : (
        <div className="mx-auto max-w-4xl space-y-2">
          <div className="relative grid min-h-48 place-items-center overflow-hidden rounded-lg border border-border bg-[repeating-conic-gradient(oklch(var(--muted))_0_25%,transparent_0_50%)] bg-[length:16px_16px]">
            <img
              src={oldUrl ?? ""}
              alt="Before"
              className="max-h-[60vh] max-w-full object-contain"
            />
            <div
              className="absolute inset-0 grid place-items-center overflow-hidden"
              style={
                activeMode === "swipe"
                  ? { clipPath: `inset(0 ${100 - swipe}% 0 0)` }
                  : { opacity: swipe / 100 }
              }
            >
              <img
                src={newUrl ?? ""}
                alt="After"
                className="max-h-[60vh] max-w-full object-contain"
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            {activeMode === "swipe" ? "Reveal" : "After opacity"}
            <input
              aria-label={activeMode === "swipe" ? "Swipe reveal percentage" : "Overlay opacity"}
              type="range"
              min="0"
              max="100"
              value={swipe}
              onChange={(event) => setSwipe(Number(event.target.value))}
              className="flex-1"
            />
            <span className="w-9 font-mono">{swipe}%</span>
          </label>
        </div>
      )}
    </section>
  );
}

function ModeButton({
  active,
  children,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  children: React.ReactNode;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      className="app-segmented-item flex h-6 items-center gap-1.5 rounded px-2 [&_svg]:size-3.5"
    >
      {icon}
      {children}
    </button>
  );
}

function ImagePanel({
  label,
  caption = label,
  side,
  url,
}: {
  label: string;
  caption?: string;
  side: ImageSide | null;
  url: string | null;
}) {
  const [dimensions, setDimensions] = useState("—");
  return (
    <figure className="overflow-hidden rounded-lg border border-border bg-muted/30">
      <figcaption className="flex items-center justify-between border-b border-border px-2 py-1.5 text-xs font-medium">
        {caption}
        <span className="font-mono text-[10px] text-muted-foreground">
          {side == null ? "missing" : `${dimensions} · ${formatBytes(side.bytes)}`}
        </span>
      </figcaption>
      <div className="grid min-h-40 place-items-center p-2">
        {side == null || url == null ? (
          <span className="text-xs text-muted-foreground">No {label.toLowerCase()} image</span>
        ) : (
          <img
            src={url}
            alt={`${label} version`}
            onLoad={(event) =>
              setDimensions(
                `${event.currentTarget.naturalWidth}×${event.currentTarget.naturalHeight}`,
              )
            }
            className="max-h-[55vh] max-w-full object-contain"
          />
        )}
      </div>
    </figure>
  );
}

async function loadSide(path: string, side: ImageSideName): Promise<ImageSide | null> {
  try {
    return await api.imageSide(path, side);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

function toDataUrl(side: ImageSide | null): string | null {
  return side == null ? null : `data:${side.mimeType};base64,${side.data}`;
}

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
