'use client';

/**
 * One step of an agent's work in the chat timeline.
 *
 * Rendered from a `WorkItem` (src/lib/agent/work-items.ts): the row and its
 * expanded body depend only on the item's kind, never on which agent
 * produced it. An edit shows its diff, a command its output, a plan its
 * checklist; anything else shows what it acted on and what came back.
 */
import { useState } from 'react';
import { AlertCircle, Check, ChevronDown, ChevronRight, Loader2, Minus, Square, SquareCheck } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  describeGroup,
  type FileChange,
  type TodoItem,
  type WorkGroup,
  type WorkItem,
} from '@/lib/agent/work-items';

/* --------------------------------- pieces -------------------------------- */

/** The dot on the timeline rail. Opaque, so the rail does not show through. */
function StatusDot({ status }: { status: WorkItem['status'] }) {
  return (
    <div
      className={cn(
        'z-10 flex size-[14px] shrink-0 items-center justify-center rounded-full border-[1.5px] bg-surface',
        status === 'failed' ? 'border-danger-border' : 'border-border',
      )}
    >
      {status === 'done' && <Check size={8} className="text-muted" />}
      {status === 'running' && <Loader2 size={8} className="animate-spin text-muted" />}
      {status === 'failed' && <AlertCircle size={8} className="text-danger" />}
      {status === 'interrupted' && <Minus size={8} className="text-subtle" />}
    </div>
  );
}

/** "+12 −3" for a set of file changes. Hidden when nothing was counted. */
export function ChangeCount({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  if (additions === 0 && deletions === 0) return null;
  return (
    <span className={cn('shrink-0 text-[11px] tabular-nums', className)}>
      {additions > 0 && <span className="text-success">+{additions}</span>}
      {deletions > 0 && <span className={cn('text-danger', additions > 0 && 'ml-1')}>−{deletions}</span>}
    </span>
  );
}

/** Unified-diff text with added and removed lines tinted. */
export function DiffView({ diff, truncated }: { diff: string; truncated?: boolean }) {
  const lines = diff.replace(/\n+$/, '').split('\n').filter((line) => !line.startsWith('\\ No newline'));
  return (
    <div className="overflow-hidden rounded border border-border bg-bg">
      <pre className="modern-scrollbar max-h-64 overflow-auto py-1 font-mono text-[11px] leading-[1.55]">
        {lines.map((line, i) => {
          const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
          return (
            <div
              key={i}
              className={cn(
                'whitespace-pre px-2',
                kind === 'add' && 'bg-success-soft text-fg',
                kind === 'del' && 'bg-danger-soft text-fg',
                kind === 'hunk' && 'text-subtle',
                kind === 'ctx' && 'text-muted',
              )}
            >
              {line || ' '}
            </div>
          );
        })}
      </pre>
      {truncated && <div className="border-t border-border px-2 py-1 text-[11px] text-subtle">Diff shortened.</div>}
    </div>
  );
}

function FileChangeBody({ files }: { files: FileChange[] }) {
  return (
    <div className="space-y-1.5">
      {files.map((file) => (
        <div key={file.path}>
          {files.length > 1 && (
            <div className="mb-1 flex items-center gap-2 text-[11px]">
              <span className="min-w-0 truncate font-mono text-muted" title={file.path}>{file.path}</span>
              <ChangeCount additions={file.additions} deletions={file.deletions} />
            </div>
          )}
          {file.diff ? (
            <DiffView diff={file.diff} truncated={file.truncated} />
          ) : (
            <div className="text-[11px] text-subtle">
              {file.operation === 'delete' ? 'File deleted.' : 'No line changes recorded.'}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function Pre({ children, tone }: { children: string; tone?: 'danger' }) {
  return (
    <pre
      className={cn(
        'modern-scrollbar max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border bg-bg p-2 font-mono text-[11px] leading-[1.5]',
        tone === 'danger' ? 'border-danger-border text-danger' : 'border-border text-muted',
      )}
    >
      {children}
    </pre>
  );
}

function CommandBody({ item, liveOutput }: { item: WorkItem; liveOutput?: string }) {
  const command = item.command;
  if (!command) return null;
  const output = command.output ?? (item.status === 'running' ? liveOutput : undefined);
  return (
    <div className="space-y-1.5">
      <pre className="modern-scrollbar max-h-24 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-soft p-2 font-mono text-[11px] text-fg">
        {command.command}
      </pre>
      {output ? (
        <>
          {command.truncated && <div className="text-[11px] text-subtle">Showing the end of the output.</div>}
          <Pre>{output}</Pre>
        </>
      ) : item.status === 'running' ? (
        <div className="text-[11px] text-subtle">{command.background ? 'Running in the background.' : 'Running…'}</div>
      ) : item.status === 'interrupted' ? null : (
        <div className="text-[11px] text-subtle">No output.</div>
      )}
      {typeof command.exitCode === 'number' && command.exitCode !== 0 && (
        <div className="text-[11px] text-danger">Exited with code {command.exitCode}.</div>
      )}
    </div>
  );
}

export function TodoChecklist({ todos }: { todos: TodoItem[] }) {
  return (
    <ul className="space-y-1">
      {todos.map((todo, i) => (
        <li key={i} className="flex items-start gap-2 text-[13px] leading-snug">
          {todo.status === 'completed' ? (
            <SquareCheck size={14} className="mt-[2px] shrink-0 text-muted" />
          ) : todo.status === 'in_progress' ? (
            <Loader2 size={14} className="mt-[2px] shrink-0 animate-spin text-fg" />
          ) : (
            <Square size={14} className="mt-[2px] shrink-0 text-subtle" />
          )}
          <span className={cn(todo.status === 'completed' ? 'text-muted line-through decoration-border-strong' : todo.status === 'in_progress' ? 'text-fg' : 'text-fg/80')}>
            {todo.text}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** What the expanded row shows. `rawInput` is the fallback for unknown tools. */
function WorkBody({ item, liveOutput, rawInput }: { item: WorkItem; liveOutput?: string; rawInput?: unknown }) {
  const body = (() => {
    switch (item.kind) {
      case 'file_change':
        return item.files?.length ? <FileChangeBody files={item.files} /> : null;
      case 'command':
        return <CommandBody item={item} liveOutput={liveOutput} />;
      case 'todo_list':
        return item.todos?.length ? <TodoChecklist todos={item.todos} /> : null;
      default:
        return null;
    }
  })();
  const hasInput = rawInput !== undefined && rawInput !== null && Object.keys(rawInput as object).length > 0;
  return (
    <div className="space-y-1.5">
      {body}
      {!body && item.detail && (
        <div className="break-words font-mono text-[11px] text-muted [overflow-wrap:anywhere]">{item.detail}</div>
      )}
      {!body && item.result && <Pre>{item.result}</Pre>}
      {!body && !item.result && !item.detail && hasInput && <Pre>{JSON.stringify(rawInput, null, 2)}</Pre>}
      {item.error && <Pre tone="danger">{item.error}</Pre>}
      {item.status === 'interrupted' && (
        <div className="text-[11px] text-subtle">Stopped before it finished.</div>
      )}
    </div>
  );
}

function hasBody(item: WorkItem, rawInput: unknown): boolean {
  if (item.error || item.result || item.command || item.todos?.length) return true;
  if (item.files?.some((f) => f.diff || f.operation === 'delete')) return true;
  if (item.detail && item.detail.length > 60) return true;
  return item.kind !== 'read' && item.kind !== 'search' && rawInput != null && Object.keys(rawInput as object).length > 0;
}

/* ---------------------------------- rows --------------------------------- */

const rowButton =
  'flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm p-0 text-left text-[13px] text-muted transition-colors hover:text-fg pointer-coarse:text-sm';

export function WorkRow({
  item,
  liveOutput,
  rawInput,
  defaultOpen = false,
  children,
}: {
  item: WorkItem;
  /** Output so far of a command that is still running. */
  liveOutput?: string;
  /** The tool's raw input, shown when the item has nothing better. */
  rawInput?: unknown;
  defaultOpen?: boolean;
  /** Rendered under the row (a subagent's nested steps). */
  children?: React.ReactNode;
}) {
  // Open or closed by default (the newest plan is open, older ones fold as
  // new ones arrive) until the user chooses, after which their choice holds.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? defaultOpen;
  const setOpen = (next: (current: boolean) => boolean) => setChosen(next(open));
  const expandable = hasBody(item, rawInput);
  const additions = item.files?.reduce((n, f) => n + f.additions, 0) ?? 0;
  const deletions = item.files?.reduce((n, f) => n + f.deletions, 0) ?? 0;
  // A running command with output worth watching opens by itself.
  const showOpen = open || (item.kind === 'command' && item.status === 'running' && Boolean(liveOutput));

  return (
    <div>
      <div className="flex h-7 items-center gap-2.5 pointer-coarse:h-9">
        <StatusDot status={item.status} />
        <button
          type="button"
          className={cn(rowButton, !expandable && 'cursor-default hover:text-muted')}
          onClick={() => expandable && setOpen((v) => !v)}
          aria-expanded={expandable ? showOpen : undefined}
        >
          <span className={cn('shrink-0 font-medium', item.status === 'failed' && 'text-danger')}>{item.title}</span>
          {item.detail && (
            <span
              className={cn(
                'min-w-0 truncate text-subtle',
                (item.kind === 'file_change' || item.kind === 'read' || item.kind === 'search') && 'font-mono text-xs',
              )}
              title={item.detail}
            >
              {item.detail}
            </span>
          )}
          <ChangeCount additions={additions} deletions={deletions} />
          {expandable && (showOpen ? <ChevronDown size={11} className="shrink-0" /> : <ChevronRight size={11} className="shrink-0" />)}
        </button>
      </div>
      {showOpen && expandable && (
        <div className="pb-1.5 pl-[26px]">
          <WorkBody item={item} liveOutput={liveOutput} rawInput={rawInput} />
        </div>
      )}
      {children}
    </div>
  );
}

/** Several routine steps (reads, searches) folded into one row. */
export function WorkGroupRow({ group }: { group: WorkGroup }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="flex h-7 items-center gap-2.5 pointer-coarse:h-9">
        <StatusDot status="done" />
        <button type="button" className={rowButton} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <span className="font-medium">{describeGroup(group)}</span>
          {open ? <ChevronDown size={11} className="shrink-0" /> : <ChevronRight size={11} className="shrink-0" />}
        </button>
      </div>
      {open && (
        <ul className="space-y-0.5 pb-1.5 pl-[26px]">
          {group.items.map((item) => (
            <li key={item.id} className="flex min-w-0 items-baseline gap-1.5 text-[12px]">
              <span className="shrink-0 text-muted">{item.title}</span>
              <span className="min-w-0 truncate font-mono text-[11px] text-subtle" title={item.detail}>{item.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
