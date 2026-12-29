import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FileDiffMetadata } from "@pierre/diffs/react";
import { Check, ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";

export function CustomFileHeader({
  additions,
  collapsed,
  deletions,
  fileDiff,
  hasMergeConflicts = false,
  onCollapsedChange,
  onViewedChange,
  actions,
  viewed,
}: {
  additions: number;
  collapsed: boolean;
  deletions: number;
  fileDiff: FileDiffMetadata;
  hasMergeConflicts?: boolean;
  onCollapsedChange: (next: boolean) => void;
  onViewedChange: (next: boolean) => void;
  viewed: boolean;
  actions?: ReactNode;
}) {
  // Git reports no totals for conflicted files, so their hunks are counted.
  const counts = useMemo(
    () =>
      additions > 0 || deletions > 0
        ? { additions, deletions }
        : fileDiff.hunks.reduce(
            (total, hunk) => ({
              additions: total.additions + hunk.additionLines,
              deletions: total.deletions + hunk.deletionLines,
            }),
            { additions: 0, deletions: 0 },
          ),
    [additions, deletions, fileDiff.hunks],
  );

  return (
    <div
      className={cn(
        "app-file-header flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1 px-2.5 py-1",
        !collapsed && "app-file-header-open",
      )}
    >
      <div className="flex min-w-0 flex-[1_1_8rem] items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label={collapsed ? `Expand ${fileDiff.name}` : `Collapse ${fileDiff.name}`}
          aria-pressed={collapsed}
          onClick={() => onCollapsedChange(!collapsed)}
          className="size-7 shrink-0 text-muted-foreground"
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 transition-transform duration-150 ease-out",
              !collapsed && "rotate-90",
            )}
          />
        </Button>
        <PathLabel path={fileDiff.name} />
        {hasMergeConflicts ? (
          <Badge variant="warning" className="shrink-0 text-[10px] uppercase">
            Conflict
          </Badge>
        ) : null}
      </div>
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
        {/* Occasional actions hold their space but stay invisible until the row
            is hovered, focused, or selected, so 79 file headers do not each
            render a permanent cluster of icons. */}
        {actions != null ? (
          <div className="app-file-actions flex items-center">{actions}</div>
        ) : null}
        {counts.additions > 0 || counts.deletions > 0 ? (
          <span className="relative top-px flex items-center gap-1.5 font-mono text-[11.5px] leading-none tabular-nums">
            {counts.additions > 0 ? (
              <span className="text-diff-added">+{counts.additions.toLocaleString()}</span>
            ) : null}
            {counts.deletions > 0 ? (
              <span className="text-diff-deleted">−{counts.deletions.toLocaleString()}</span>
            ) : null}
          </span>
        ) : null}
        <ViewedButton
          filePath={fileDiff.name}
          viewed={viewed}
          onClick={() => onViewedChange(!viewed)}
        />
      </div>
    </div>
  );
}

type PathToken =
  | {
      key: string;
      kind: "ellipsis";
      label: string;
    }
  | {
      key: string;
      kind: "segment";
      label: string;
      role: "leaf" | "parent" | "root";
    };

function segmentRole(index: number, count: number): "leaf" | "parent" | "root" {
  if (index === count - 1) return "leaf";
  if (index === 0) return "root";
  return "parent";
}

function buildVariants(segments: string[]): PathToken[][] {
  const n = segments.length;
  if (n === 0) return [[]];
  if (n === 1) {
    return [[{ key: `leaf:${segments[0]}`, kind: "segment", label: segments[0]!, role: "leaf" }]];
  }

  const variants: PathToken[][] = [];

  variants.push(
    segments.map((segment, index) => ({
      key: `full:${segments.slice(0, index + 1).join("/")}`,
      kind: "segment",
      label: segment,
      role: segmentRole(index, n),
    })),
  );

  for (let kept = n - 2; kept >= 1; kept--) {
    const tokens: PathToken[] = [
      { key: `root:${segments[0]}`, kind: "segment", label: segments[0]!, role: "root" },
      { key: `ellipsis:${kept}`, kind: "ellipsis", label: "..." },
    ];
    for (let i = n - kept; i < n; i++) {
      tokens.push({
        key: `tail:${kept}:${segments.slice(0, i + 1).join("/")}`,
        kind: "segment",
        label: segments[i]!,
        role: i === n - 1 ? "leaf" : "parent",
      });
    }
    variants.push(tokens);
  }

  variants.push([
    { key: "ellipsis:leaf", kind: "ellipsis", label: "..." },
    { key: `leaf:${segments.join("/")}`, kind: "segment", label: segments[n - 1]!, role: "leaf" },
  ]);
  variants.push([
    {
      key: `leaf-only:${segments.join("/")}`,
      kind: "segment",
      label: segments[n - 1]!,
      role: "leaf",
    },
  ]);

  return variants;
}

let measureCanvas: HTMLCanvasElement | null = null;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!measureCanvas) measureCanvas = document.createElement("canvas");
  return measureCanvas.getContext("2d");
}

function getCanvasFont(el: Element): string {
  const s = getComputedStyle(el);
  return `${s.fontStyle} ${s.fontVariant} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
}

function measureVariant(
  tokens: PathToken[],
  ctx: CanvasRenderingContext2D,
  separatorPaddingPx: number,
): number {
  let width = 0;
  const slashWidth = ctx.measureText("/").width;
  for (let i = 0; i < tokens.length; i++) {
    if (i > 0) width += slashWidth + separatorPaddingPx * 2;
    width += ctx.measureText(tokens[i]!.label).width;
  }
  return width;
}

/** The width that everything beside the label takes up in its parent. */
function getTakenWidth(el: HTMLElement, parent: HTMLElement): number {
  const style = getComputedStyle(parent);
  const padding = parseFloat(style.paddingLeft || "0") + parseFloat(style.paddingRight || "0");
  const gap = parseFloat(style.columnGap || style.gap || "0");
  const children = Array.from(parent.children) as HTMLElement[];
  const visible = children.filter((c) => getComputedStyle(c).display !== "none");
  let used = 0;
  for (const child of visible) {
    if (child === el) continue;
    used += child.getBoundingClientRect().width;
  }
  const totalGaps = Math.max(0, visible.length - 1);
  return padding + used + totalGaps * gap;
}

function PathLabel({ path }: { path: string }) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const segments = useMemo(() => path.split("/").filter(Boolean), [path]);
  const variants = useMemo(() => buildVariants(segments), [segments]);
  const [variantIndex, setVariantIndex] = useState(0);

  useLayoutEffect(() => {
    const el = containerRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const ctx = getMeasureCtx();
    if (!ctx) return;

    const update = () => {
      ctx.font = getCanvasFont(el);
      const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const separatorPaddingPx = rootFontSize * 0.35;
      const taken = getTakenWidth(el, parent);
      // The bare name sets the parent's basis, so a narrow header wraps the
      // counts and actions below it before it cuts the name off.
      const nameWidth = measureVariant(variants[variants.length - 1]!, ctx, separatorPaddingPx);
      parent.style.flexBasis = `${Math.ceil(taken + nameWidth)}px`;
      const available = Math.max(0, parent.clientWidth - taken);
      let chosen = variants.length - 1;
      for (let i = 0; i < variants.length; i++) {
        const width = measureVariant(variants[i]!, ctx, separatorPaddingPx);
        if (width <= available) {
          chosen = i;
          break;
        }
      }
      setVariantIndex((prev) => (prev === chosen ? prev : chosen));
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [variants]);

  const tokens = variants[Math.min(variantIndex, variants.length - 1)] ?? [];

  return (
    <span
      ref={containerRef}
      // An explicit line height keeps the name on the counts' baseline inside
      // Pierre's header slot too, which would pass down its own.
      className="app-path-label text-[13px] font-medium leading-normal text-foreground"
      translate="no"
      title={path}
    >
      {tokens.map((token, index) => {
        const className =
          token.kind === "ellipsis"
            ? "app-path-ellipsis"
            : `app-path-segment app-path-segment-${token.role}`;
        return (
          <span className={className} key={token.key}>
            {index > 0 ? <span className="app-path-separator">/</span> : null}
            <span className="app-path-token">{token.label}</span>
          </span>
        );
      })}
    </span>
  );
}

/**
 * The review loop's primary control, so it keeps its text label and a fixed
 * rightmost position that never shifts as sibling controls appear. It drops the
 * resting border a bordered pill would repeat down the whole file list; the
 * same mark as in the file list carries the checked state instead.
 */
function ViewedButton({
  filePath,
  onClick,
  viewed,
}: {
  filePath: string;
  onClick: () => void;
  viewed: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={viewed ? `Mark ${filePath} unviewed` : `Mark ${filePath} viewed`}
      aria-pressed={viewed}
      onClick={onClick}
      className="app-viewed-button ml-0.5 h-7 gap-1.5 px-2 font-sans text-[11.5px] leading-none text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      <span aria-hidden="true" className="app-viewed-mark">
        {viewed ? <Check strokeWidth={3} /> : null}
      </span>
      <span>Viewed</span>
    </Button>
  );
}
