'use client';

/**
 * What a turn changed, at the end of its reply: "4 files changed +120 −31",
 * the files behind it, and Undo when the turn has a checkpoint.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, FileDiff, Loader2, Undo2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { TurnPartData } from '@/lib/agent/stream-parts';
import { summarizeChangedFiles } from '@/lib/agent/work-items';
import { ChangeCount } from './WorkRow';

const STATUS_LABEL = { added: 'New', modified: 'Edited', deleted: 'Deleted' } as const;

export function TurnSummary({
  turn,
  undoLabel,
  undoDisabledReason,
  undoing,
  onUndo,
}: {
  turn: TurnPartData;
  /** "Undo" for the latest turn, "Rewind to here" for an earlier one. Absent: no undo offered. */
  undoLabel?: string;
  /** Why undo is unavailable right now (shown as the button's tooltip). */
  undoDisabledReason?: string | null;
  undoing?: boolean;
  onUndo?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const totals = summarizeChangedFiles(turn.files);
  // Nothing changed: nothing to show. (A turn whose changes could not be
  // listed still gets the card, so it can be undone.)
  if (totals.files === 0 && !turn.filesUnknown) return null;
  const canUndo = Boolean(turn.checkpoint && undoLabel && onUndo);
  const listed = totals.files > 0;

  return (
    <div className="mt-2 rounded-lg border border-border bg-elevated/60 text-[13px]">
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => listed && setOpen((v) => !v)}
          aria-expanded={listed ? open : undefined}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left text-muted transition-colors',
            listed ? 'hover:text-fg' : 'cursor-default',
          )}
        >
          <FileDiff size={14} strokeWidth={1.75} className="shrink-0" />
          <span className="truncate text-fg">
            {listed
              ? `${totals.files}${turn.truncated ? '+' : ''} file${totals.files === 1 ? '' : 's'} changed`
              : 'This turn may have changed files'}
          </span>
          <ChangeCount additions={totals.additions} deletions={totals.deletions} className="text-xs" />
          {listed && (open ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />)}
        </button>
        {canUndo && (
          <button
            type="button"
            onClick={onUndo}
            disabled={Boolean(undoDisabledReason) || undoing}
            title={undoDisabledReason ?? 'Put the project back to before this turn'}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted transition-colors hover:bg-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted"
          >
            {undoing ? <Loader2 size={12} className="animate-spin" /> : <Undo2 size={12} />}
            {undoLabel}
          </button>
        )}
      </div>
      {open && listed && (
        <ul className="modern-scrollbar max-h-56 space-y-0.5 overflow-auto border-t border-border px-2.5 py-1.5">
          {turn.files.map((file) => (
            <li key={file.path} className="flex items-center gap-2 text-xs">
              <span
                className={cn(
                  'w-12 shrink-0 text-[11px]',
                  file.status === 'added' ? 'text-success' : file.status === 'deleted' ? 'text-danger' : 'text-subtle',
                )}
              >
                {STATUS_LABEL[file.status]}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-muted" title={file.path}>{file.path}</span>
              <ChangeCount additions={file.additions} deletions={file.deletions} />
            </li>
          ))}
          {turn.truncated && <li className="text-[11px] text-subtle">More files changed than are listed.</li>}
        </ul>
      )}
    </div>
  );
}
