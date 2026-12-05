'use client';

/**
 * Small pieces shared by the Models, Settings and Judging tabs: copy button,
 * confirm dialog, row menu, money field, and the draft/toggle hooks that keep
 * typing safe while the page refreshes in the background.
 */
import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Check, Copy, Loader2, MoreHorizontal } from 'lucide-react';
import type { AgentBackend } from '@/lib/agent/backend-resolution';
import { Notice } from '@/components/ui/badge';
import { Button, buttonClass, type ButtonVariant } from '@/components/ui/button';
import { Card, SectionHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { TextInput } from '@/components/ui/field';
import { Menu } from '@/components/ui/menu';
import { useClampToViewport } from '@/components/ui/use-clamp-to-viewport';
import { cn } from '@/lib/utils';

export const AGENT_LABEL: Record<AgentBackend, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
};

/** What each agent appends to a custom endpoint's base URL. */
export const AGENT_PATH: Record<AgentBackend, string> = {
  'claude-code': '/v1/messages',
  codex: '/responses',
  opencode: '/chat/completions',
};

export const EFFORT_LABEL: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/** The sentence to show for a failed call: the API's own when it sent one. */
export function errorText(err: unknown, fallback = 'That didn’t work. Try again.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** "" → null (no value); anything else → a number, NaN when it isn't one. */
export function numberOrNull(text: string): number | null {
  const trimmed = text.trim().replace(/^\$/, '').replace(/,/g, '');
  if (trimmed === '') return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
}

export function numberText(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? '' : String(n);
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 aria-hidden className={cn('h-3.5 w-3.5 animate-spin', className)} />;
}

/** A titled card: the unit every section of these tabs is built from. */
export function Panel({
  title,
  description,
  action,
  children,
  className,
  tone,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
  tone?: 'danger';
}) {
  return (
    <Card className={cn('p-4 sm:p-5', tone === 'danger' && 'border-danger-border', className)}>
      <SectionHeader title={title} description={description} action={action} />
      {children != null && <div className="mt-4">{children}</div>}
    </Card>
  );
}

export function CopyButton({
  text,
  label = 'Copy',
  size = 'xs',
  variant = 'outline',
  className,
}: {
  text: string;
  label?: string;
  size?: 'xs' | 'sm';
  variant?: ButtonVariant;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1_600);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? <Check className="h-3.5 w-3.5" strokeWidth={2} /> : <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />}
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </Button>
  );
}

/** A command or secret on one line, with its copy button. */
export function CopyLine({ text, label }: { text: string; label?: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-bg py-1.5 pl-3 pr-1.5">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-fg [scrollbar-width:none]">{text}</code>
      <CopyButton text={text} label={label} variant="ghost" />
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  variant = 'danger',
  busy = false,
  error,
  onConfirm,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  confirmLabel: string;
  variant?: ButtonVariant;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={busy ? () => {} : onClose}
      title={title}
      description={description}
      size="sm"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={variant} onClick={onConfirm} disabled={busy}>
            {busy && <Spinner />}
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      {error && (
        <Notice tone="danger" role="alert" className={children ? 'mt-3' : undefined}>
          {error}
        </Notice>
      )}
    </Dialog>
  );
}

/** A "more actions" button with its popover; closes on outside click and Escape. */
export function RowMenu({ label, children }: { label: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useClampToViewport<HTMLDivElement>(open);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={buttonClass({ variant: 'ghost', size: 'icon-sm' })}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open && (
        <Menu ref={menuRef} className="absolute right-0 top-full z-30 mt-1 w-52">
          {children(close)}
        </Menu>
      )}
    </div>
  );
}

/** A dollar amount field. Empty means "no value". */
export function MoneyInput({
  value,
  onChange,
  placeholder = 'No cap',
  id,
  disabled,
  invalid,
  'aria-label': ariaLabel,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  id?: string;
  disabled?: boolean;
  invalid?: boolean;
  'aria-label'?: string;
}) {
  return (
    <span className="relative block">
      <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted">
        $
      </span>
      <TextInput
        id={id}
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        className="pl-6 tabular-nums"
      />
    </span>
  );
}

/**
 * A form value that follows the server until the admin edits it. Background
 * refreshes never overwrite typing: once edited, the draft wins until it is
 * saved (it then equals the server value again) or reset.
 */
export function useDraft<T>(server: T): { value: T; set: (next: T) => void; dirty: boolean; reset: () => void } {
  const [draft, setDraft] = useState<{ value: T } | null>(null);
  const dirty = draft !== null && JSON.stringify(draft.value) !== JSON.stringify(server);
  const set = useCallback((next: T) => setDraft({ value: next }), []);
  const reset = useCallback(() => setDraft(null), []);
  return { value: draft ? draft.value : server, set, dirty, reset };
}

/**
 * An on/off setting saved the moment it is flipped. Shows the new position
 * at once and falls back to the server's if saving fails.
 */
export function useInstantToggle(
  server: boolean,
  save: (next: boolean) => Promise<void>,
  onError: (message: string) => void,
): { checked: boolean; busy: boolean; onChange: (next: boolean) => void } {
  const [pending, setPending] = useState<boolean | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const onChange = useCallback((next: boolean) => {
    setPending(next);
    saveRef
      .current(next)
      .catch((err) => errorRef.current(errorText(err)))
      .finally(() => setPending(null));
  }, []);
  return { checked: pending ?? server, busy: pending !== null, onChange };
}

/** A choice saved the moment it is picked (useInstantToggle for more than two options). */
export function useInstantChoice<T extends string>(
  server: T,
  save: (next: T) => Promise<void>,
  onError: (message: string) => void,
): { value: T; busy: boolean; onChange: (next: T) => void } {
  const [pending, setPending] = useState<T | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const onChange = useCallback((next: T) => {
    setPending(next);
    saveRef
      .current(next)
      .catch((err) => errorRef.current(errorText(err)))
      .finally(() => setPending(null));
  }, []);
  return { value: pending ?? server, busy: pending !== null, onChange };
}

export interface ChoiceOption<T extends string> {
  value: T;
  title: ReactNode;
  description?: ReactNode;
  icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
}

/**
 * One of a few options, as cards side by side (stacked on a phone). A real
 * radio group: one tab stop, arrow keys move the choice, Home/End jump.
 */
export function ChoiceCards<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
  className,
}: {
  /** Names the group for screen readers. */
  label: string;
  options: readonly ChoiceOption<T>[];
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = Math.max(0, options.findIndex((o) => o.value === value));
  const move = (index: number) => {
    const next = (index + options.length) % options.length;
    refs.current[next]?.focus();
    if (options[next].value !== value) onChange(options[next].value);
  };
  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={cn('grid gap-2', options.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2', className)}
    >
      {options.map((option, i) => {
        const active = option.value === value;
        const Icon = option.icon;
        return (
          <button
            key={option.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={i === selectedIndex ? 0 : -1}
            disabled={disabled}
            onClick={() => {
              if (!active) onChange(option.value);
            }}
            onKeyDown={(e) => {
              const key = e.key;
              if (key === 'ArrowRight' || key === 'ArrowDown') move(i + 1);
              else if (key === 'ArrowLeft' || key === 'ArrowUp') move(i - 1);
              else if (key === 'Home') move(0);
              else if (key === 'End') move(options.length - 1);
              else return;
              e.preventDefault();
            }}
            className={cn(
              'flex min-w-0 items-start gap-2.5 rounded-xl border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-not-allowed disabled:opacity-60',
              active ? 'border-accent bg-accent-soft' : 'border-border bg-bg hover:border-border-strong hover:bg-elevated',
            )}
          >
            {Icon && (
              <span
                className={cn(
                  'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border',
                  active ? 'border-accent/30 bg-bg text-accent' : 'border-border bg-elevated text-muted',
                )}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
              </span>
            )}
            <span className="min-w-0 flex-1">
              <span className={cn('block text-sm font-medium', active ? 'text-accent' : 'text-fg')}>{option.title}</span>
              {option.description && <span className="mt-0.5 block text-xs leading-relaxed text-muted">{option.description}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** A switch with its label and explanation; the whole setting on one row. */
export function SettingRow({
  title,
  description,
  control,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-start justify-between gap-4', className)}>
      <div className="min-w-0">
        <div className="text-sm font-medium text-fg">{title}</div>
        {description && <div className="mt-0.5 text-[13px] leading-relaxed text-muted">{description}</div>}
      </div>
      <div className="flex shrink-0 items-center pt-0.5">{control}</div>
    </div>
  );
}

/** A contestant's picture, or their initial when there is none. */
export function Avatar({ name, imageUrl, size = 28 }: { name: string; imageUrl: string | null | undefined; size?: number }) {
  const box = { width: size, height: size };
  if (imageUrl) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={imageUrl} alt="" style={box} referrerPolicy="no-referrer" className="shrink-0 rounded-full border border-border object-cover" />;
  }
  return (
    <span
      aria-hidden
      style={{ ...box, fontSize: Math.round(size * 0.42) }}
      className="inline-flex shrink-0 items-center justify-center rounded-full border border-border bg-elevated font-semibold text-muted"
    >
      {(name.trim()[0] ?? '?').toUpperCase()}
    </span>
  );
}
