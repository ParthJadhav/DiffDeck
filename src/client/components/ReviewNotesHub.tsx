import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CornerDownRight, Edit3, MessageSquarePlus, RotateCcw, Search, Trash2 } from "lucide-react";
import type { NoteDraft } from "../lib/reviewSession.js";
import { filterNotes, type LabelFilter, type NoteFilter } from "../lib/noteFilters.js";
import type { CommentExportRecord } from "../lib/commentExport.js";
import type { NoteCheck, UncheckedNotes } from "../lib/noteChecks.js";
import { cn } from "../lib/cn.js";
import { splitPath } from "../lib/fileListRows.js";
import { focusTextEnd, isSubmitShortcut } from "../lib/keyboard.js";
import { ComposerHint } from "./diff/ComposerHint.js";
import { NoteIntentBadge, NoteIntentPicker } from "./diff/NoteIntent.js";
import { Button } from "./ui/button.js";
import { Textarea } from "./ui/textarea.js";

const labelOptions = [
  ["all", "All labels"],
  ["blocking", "Blocking"],
  ["nit", "Nit"],
  ["fyi", "FYI"],
  ["unlabelled", "Unlabelled"],
] as const;
const noteFilters: readonly NoteFilter[] = ["all", "open", "stale", "resolved"];
const filterLabels: Record<NoteFilter, string> = {
  all: "All",
  open: "Open",
  resolved: "Resolved",
  stale: "Stale",
};

/**
 * The notes queue: every note grouped by file in review order, with the exact
 * packet preview underneath. It owns a full sidebar tab so reviewing notes
 * before handoff never competes with the file list for height.
 */
export function ReviewNotesHub({
  comments,
  footer,
  header,
  onDelete,
  onJump,
  onUpdate,
  unchecked,
}: {
  comments: readonly CommentExportRecord[];
  footer?: ReactNode;
  header?: ReactNode;
  onDelete: (comment: CommentExportRecord) => void;
  onJump: (comment: CommentExportRecord) => void;
  onUpdate: (comment: CommentExportRecord) => void;
  unchecked: UncheckedNotes;
}) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const searching = query.trim().length > 0;
  const [label, setLabel] = useState<LabelFilter>("all");
  const labelSelect = useRef<HTMLSelectElement>(null);
  const allStatuses = useRef<HTMLButtonElement>(null);
  const [filter, setFilter] = useState<NoteFilter>("all");
  const [editing, setEditing] = useState<(NoteDraft & { id: string }) | null>(null);
  const pendingFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (editing != null || pendingFocus.current == null) return;
    const id = pendingFocus.current;
    pendingFocus.current = null;
    const card = document.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(id)}"]`);
    // A saved edit can remove a note from the search or label results.
    (card ?? (searching ? search.current : labelSelect.current) ?? allStatuses.current)?.focus({
      preventScroll: true,
    });
  }, [editing, searching]);
  const { labels, counts, groups } = useMemo(
    () => filterNotes(comments, label, filter, query, unchecked),
    [comments, label, filter, query, unchecked],
  );

  // Leaving the editor returns focus to the note card, so the reviewer's place
  // in the queue survives and global shortcuts are live again.
  const focusNote = (id: string) => {
    pendingFocus.current = id;
  };
  const saveEdit = (comment: CommentExportRecord, draft: NoteDraft) => {
    onUpdate({ ...comment, body: draft.body.trim(), intent: draft.intent });
    focusNote(comment.id);
    setEditing(null);
  };
  const cancelEdit = (id: string) => {
    focusNote(id);
    setEditing(null);
  };

  if (comments.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-y-auto">
        <div className="mx-6 my-auto max-w-[15rem] space-y-2 self-center text-center">
          <MessageSquarePlus aria-hidden="true" className="mx-auto size-5 text-muted-foreground" />
          <p className="text-[12.5px] font-medium text-foreground">No notes yet</p>
          <p className="text-[11.5px] leading-[1.45] text-muted-foreground">
            Click a line number in the diff, or press <kbd>C</kbd> on the selected file, to leave a
            note for your agent.
          </p>
        </div>
        {footer != null ? <div className="app-notes-footer shrink-0 p-2">{footer}</div> : null}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <label className="app-file-search mx-2 mt-2 flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] text-muted-foreground">
        <Search aria-hidden="true" className="size-3.5 shrink-0" />
        <input
          ref={search}
          type="search"
          aria-label="Search notes by text or file path"
          placeholder="Search notes or paths"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== "Escape") return;
            event.preventDefault();
            if (query) setQuery("");
            else event.currentTarget.blur();
          }}
          className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
        />
        <span role="status" className="shrink-0 text-[11px] tabular-nums">
          {counts[filter]} of {comments.length}
          <span className="sr-only"> notes</span>
        </span>
      </label>
      {(label !== "all" || comments.some((comment) => comment.intent)) && (
        <div className="flex shrink-0 items-center gap-2 px-2 pt-2 text-[11.5px]">
          <select
            ref={labelSelect}
            aria-label="Filter notes by label"
            value={label}
            onChange={(event) => setLabel(event.target.value as LabelFilter)}
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-1.5 text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {labelOptions.map(([value, name]) => (
              <option key={value} value={value} disabled={labels[value] === 0 && label !== value}>
                {name} ({labels[value]})
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="flex h-10 shrink-0 items-center px-2">
        <div
          role="group"
          aria-label="Filter review notes"
          className="app-segmented flex w-full min-w-0 rounded-md p-0.5 text-[11px] font-medium"
        >
          {noteFilters.map((value) => (
            <button
              key={value}
              ref={value === "all" ? allStatuses : undefined}
              type="button"
              aria-pressed={filter === value}
              disabled={value !== "all" && counts[value] === 0 && filter !== value}
              onClick={() => setFilter(value)}
              className="app-segmented-item flex h-6 min-w-0 flex-auto items-center justify-center gap-1 rounded px-1"
            >
              <span className="truncate">{filterLabels[value]}</span>
              <span className="font-mono text-[10px] tabular-nums opacity-70">{counts[value]}</span>
            </button>
          ))}
        </div>
      </div>
      {searching || label !== "all" || filter !== "all" ? (
        <p className="shrink-0 px-3 pb-2 text-[11px] text-muted-foreground">
          Handoff includes all notes.
        </p>
      ) : header != null ? (
        <div className="shrink-0 px-2 pb-2">{header}</div>
      ) : null}
      <div className="min-h-28 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
        {groups.length === 0 ? (
          <div className="px-2 py-6 text-center text-[11.5px] text-muted-foreground">
            <p>No matching notes.</p>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setQuery("");
                setLabel("all");
                setFilter("all");
                allStatuses.current?.focus();
              }}
            >
              Clear note filters
            </Button>
          </div>
        ) : (
          groups.map(([filePath, notes]) => {
            const { basename, directory } = splitPath(filePath);
            return (
              <section key={filePath} aria-label={`Notes in ${filePath}`} className="mb-2">
                <h3
                  className="flex min-w-0 items-baseline gap-1.5 px-1.5 pb-1 pt-1.5 text-[11.5px]"
                  title={filePath}
                >
                  <span className="truncate font-medium text-foreground">{basename}</span>
                  {directory.length > 0 ? (
                    <span className="min-w-0 truncate text-[10.5px] text-muted-foreground">
                      {directory}
                    </span>
                  ) : null}
                  <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                    {notes.length}
                  </span>
                </h3>
                <div className="space-y-1">
                  {notes.map((comment) => (
                    <NoteCard
                      key={comment.id}
                      check={unchecked.get(comment.id)}
                      comment={comment}
                      editing={editing?.id === comment.id ? editing : null}
                      onCancelEdit={() => cancelEdit(comment.id)}
                      onDelete={() => onDelete(comment)}
                      onEditChange={(draft) => setEditing({ ...draft, id: comment.id })}
                      onJump={() => onJump(comment)}
                      onReopen={() => onUpdate({ ...comment, status: "open" })}
                      onSave={(draft) => saveEdit(comment, draft)}
                    />
                  ))}
                </div>
              </section>
            );
          })
        )}
      </div>
      {footer != null ? <div className="app-notes-footer shrink-0 p-2">{footer}</div> : null}
    </div>
  );
}

const noteStates = {
  checking: {
    badge: "Checking",
    detail: "The file changed. Looking for this note's line in the latest diff.",
  },
  failed: {
    badge: "Not checked",
    detail: "The latest diff of this file did not load, so this note's line may have moved.",
  },
  resolved: {
    badge: "Resolved",
    detail: "The original source line is no longer present.",
  },
  stale: {
    badge: "Stale",
    detail: "The source changed and this note could not be re-anchored safely.",
  },
} as const;

function NoteCard({
  check,
  comment,
  editing,
  onCancelEdit,
  onDelete,
  onEditChange,
  onJump,
  onReopen,
  onSave,
}: {
  check?: NoteCheck;
  comment: CommentExportRecord;
  editing: NoteDraft | null;
  onCancelEdit: () => void;
  onDelete: () => void;
  onEditChange: (draft: NoteDraft) => void;
  onJump: () => void;
  onReopen: () => void;
  onSave: (draft: NoteDraft) => void;
}) {
  const status = check ?? comment.status ?? "open";
  const state = status === "open" ? null : noteStates[status];
  const location = comment.scope === "file" ? "File" : `L${comment.lineNumber}`;
  return (
    <article
      data-note-id={comment.id}
      data-status={status}
      tabIndex={-1}
      className="app-note-card group rounded-md border border-border bg-background px-2 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-h-6 min-w-0 items-center gap-1.5">
        <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
          {location}
        </span>
        {editing == null ? <NoteIntentBadge intent={comment.intent} /> : null}
        {state != null ? (
          <span
            className={cn(
              "rounded px-1 py-px text-[9.5px] font-semibold uppercase",
              status === "stale" && "bg-warning-muted text-warning-foreground",
              status !== "stale" && "bg-muted text-muted-foreground",
            )}
          >
            {state.badge}
          </span>
        ) : null}
        {editing == null ? (
          <div className="app-note-actions ml-auto flex items-center">
            <NoteAction label={`Jump to note in ${comment.filePath}`} title="Jump" onClick={onJump}>
              <CornerDownRight />
            </NoteAction>
            <NoteAction
              label={`Edit note in ${comment.filePath}`}
              title="Edit"
              onClick={() => onEditChange({ body: comment.body, intent: comment.intent })}
            >
              <Edit3 />
            </NoteAction>
            {status !== "open" && check == null ? (
              <NoteAction
                label={`Reopen note in ${comment.filePath}`}
                title="Reopen"
                onClick={onReopen}
              >
                <RotateCcw />
              </NoteAction>
            ) : null}
            <NoteAction
              label={`Delete note in ${comment.filePath}`}
              title="Delete"
              onClick={onDelete}
              destructive
            >
              <Trash2 />
            </NoteAction>
          </div>
        ) : null}
      </div>
      {editing != null ? (
        <div className="mt-1">
          <Textarea
            aria-label={`Edit note for ${comment.filePath}`}
            ref={focusTextEnd}
            className="min-h-20 resize-y text-xs"
            value={editing.body}
            onChange={(event) => onEditChange({ ...editing, body: event.target.value })}
            onKeyDown={(event) => {
              if (isSubmitShortcut(event.nativeEvent)) {
                event.preventDefault();
                if (editing.body.trim().length > 0) onSave(editing);
              } else if (event.key === "Escape") {
                event.preventDefault();
                onCancelEdit();
              }
            }}
          />
          <div className="mt-1.5">
            <NoteIntentPicker
              intent={editing.intent}
              onChange={(intent) => onEditChange({ ...editing, intent })}
            />
          </div>
          <div className="mt-1.5 flex items-center gap-1 text-[11px]">
            <Button
              size="xs"
              disabled={editing.body.trim().length === 0}
              onClick={() => onSave(editing)}
            >
              Save
            </Button>
            <Button size="xs" variant="ghost" onClick={onCancelEdit}>
              Cancel
            </Button>
            <ComposerHint action="save" />
          </div>
        </div>
      ) : (
        <p className="whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-foreground">
          {comment.body}
        </p>
      )}
      {state != null ? (
        <p className="mt-1 text-[10.5px] leading-4 text-muted-foreground">{state.detail}</p>
      ) : null}
    </article>
  );
}

function NoteAction({
  children,
  destructive = false,
  label,
  onClick,
  title,
}: {
  children: ReactNode;
  destructive?: boolean;
  label: string;
  onClick: () => void;
  title: string;
}) {
  return (
    <Button
      aria-label={label}
      title={title}
      size="icon"
      variant="ghost"
      onClick={onClick}
      className={cn(
        "size-6 rounded text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
        destructive && "hover:bg-destructive/10 hover:text-destructive",
      )}
    >
      {children}
    </Button>
  );
}
