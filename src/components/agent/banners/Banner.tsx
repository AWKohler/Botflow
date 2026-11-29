'use client';

/**
 * The agent panel's banners: one lane, one look. A banner is a short
 * statement, an optional line of detail, and its actions. Everything that
 * needs the user's attention about a chat (a failed turn, a usage limit, an
 * undo that can be redone, a turn that stopped early) is one of these, so
 * the panel never stacks three differently styled notices.
 */
import { useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight, Info, TriangleAlert, X as IconX } from 'lucide-react';
import { cn } from '@/lib/utils';

export type BannerTone = 'danger' | 'warning' | 'info';

const TONE: Record<BannerTone, { box: string; icon: string }> = {
  danger: { box: 'border-danger-border bg-danger-soft', icon: 'text-danger' },
  warning: { box: 'border-warning-border bg-warning-soft', icon: 'text-warning' },
  info: { box: 'border-border bg-elevated', icon: 'text-muted' },
};

export function Banner({
  tone,
  title,
  children,
  details,
  actions,
  onDismiss,
}: {
  tone: BannerTone;
  title: React.ReactNode;
  /** A second line under the title. */
  children?: React.ReactNode;
  /** Raw technical text, behind a "Details" toggle. */
  details?: string;
  actions?: React.ReactNode;
  onDismiss?: () => void;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const Icon = tone === 'danger' ? AlertCircle : tone === 'warning' ? TriangleAlert : Info;
  return (
    <div className={cn('rounded-lg border px-3 py-2.5 text-[13px] leading-relaxed text-fg', TONE[tone].box)}>
      <div className="flex items-start gap-2.5">
        <Icon size={14} className={cn('mt-[3px] shrink-0', TONE[tone].icon)} />
        <div className="min-w-0 flex-1">
          <div className="break-words [overflow-wrap:anywhere]">{title}</div>
          {children && <div className="mt-0.5 text-xs text-muted">{children}</div>}
          {(actions || details) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
              {actions}
              {details && (
                <button
                  type="button"
                  onClick={() => setShowDetails((v) => !v)}
                  aria-expanded={showDetails}
                  className="flex items-center gap-0.5 rounded-sm text-xs text-muted transition-colors hover:text-fg"
                >
                  {showDetails ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  Details
                </button>
              )}
            </div>
          )}
          {showDetails && details && (
            <pre className="modern-scrollbar mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-bg p-2 font-mono text-[11px] text-muted">
              {details}
            </pre>
          )}
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            className="tap-44 shrink-0 rounded text-muted transition-colors hover:text-fg"
          >
            <IconX size={13} />
          </button>
        )}
      </div>
    </div>
  );
}

/** A text action inside a banner. */
export function BannerAction({
  children,
  onClick,
  disabled,
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="rounded-sm text-xs font-medium text-fg underline decoration-border-strong underline-offset-4 transition-colors hover:decoration-fg disabled:cursor-not-allowed disabled:opacity-50"
    >
      {children}
    </button>
  );
}
