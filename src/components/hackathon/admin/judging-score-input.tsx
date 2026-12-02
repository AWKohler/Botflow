'use client';

/**
 * One score: a number from 0 to the criterion's maximum for the current
 * judge. Saves on blur or Enter, and a moment after typing stops; an empty
 * field removes the score.
 */
import { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { fieldClass } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { Spinner, errorText } from './lineup-parts';

const TYPING_PAUSE_MS = 1_200;

export function ScoreInput({
  label,
  value,
  max,
  others,
  onSave,
  onFocus,
}: {
  /** The criterion's name: shown above the field and read to screen readers. */
  label: string;
  /** The score stored for the current judge, if any. */
  value: number | undefined;
  max: number;
  /** Other judges' scores for the same cell. */
  others: { judge: string; score: number }[];
  onSave: (score: number | null) => Promise<void>;
  onFocus?: () => void;
}) {
  // null = showing the stored score; a string = what the admin is typing.
  const [text, setText] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [problem, setProblem] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef({ text, value, max, onSave });
  latest.current = { text, value, max, onSave };

  const commit = async () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const now = latest.current;
    if (now.text === null) return;
    const raw = now.text.trim();
    const next = raw === '' ? null : Number(raw);
    if (next !== null && (!Number.isFinite(next) || next < 0 || next > now.max)) {
      setStatus('failed');
      setProblem(`Enter 0 to ${now.max}.`);
      return;
    }
    if (next === (now.value ?? null)) {
      setText(null);
      setStatus('idle');
      setProblem(null);
      return;
    }
    setStatus('saving');
    setProblem(null);
    try {
      await now.onSave(next);
      // Typed more while it was saving: keep that, it saves on its own.
      setText((current) => (current === now.text ? null : current));
      setStatus('saved');
      if (savedTimer.current) clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setStatus((s) => (s === 'saved' ? 'idle' : s)), 1_800);
    } catch (err) {
      setStatus('failed');
      setProblem(errorText(err, 'Not saved.'));
    }
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;

  // Leaving the page or closing the dialog mid-pause still saves what was typed.
  useEffect(
    () => () => {
      if (timer.current) void commitRef.current();
      if (savedTimer.current) clearTimeout(savedTimer.current);
    },
    [],
  );

  const shown = text ?? (value != null ? String(value) : '');
  const othersText = others.map((o) => `${o.judge} ${o.score}`).join(' · ');

  return (
    <label className="block w-[5.5rem]">
      <span className="block truncate text-[11px] font-medium text-muted" title={`${label}, 0 to ${max}`}>
        {label} <span className="font-normal text-subtle">/{max}</span>
      </span>
      <span className="relative mt-1 block">
        <Input
          type="number"
          inputMode="decimal"
          min={0}
          max={max}
          step={0.5}
          value={shown}
          placeholder="–"
          aria-label={`${label}, 0 to ${max}`}
          aria-invalid={status === 'failed' || undefined}
          onFocus={onFocus}
          onChange={(e) => {
            setText(e.target.value);
            setStatus('idle');
            setProblem(null);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => void commitRef.current(), TYPING_PAUSE_MS);
          }}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void commit();
            }
          }}
          className={cn(
            fieldClass,
            // The saved mark sits where the browser's step arrows would.
            'h-9 px-5 text-center tabular-nums [appearance:textfield] pointer-coarse:h-11 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
            status === 'failed' && 'border-danger-border',
          )}
        />
        <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2" aria-live="polite">
          {status === 'saving' && <Spinner className="h-3 w-3 text-muted" />}
          {status === 'saved' && (
            <>
              <Check className="h-3 w-3 text-success" strokeWidth={2.5} />
              <span className="sr-only">Saved</span>
            </>
          )}
        </span>
      </span>
      {status === 'failed' ? (
        <span role="alert" className="mt-1 block text-[11px] leading-tight text-danger">
          {problem ?? 'Not saved.'}
        </span>
      ) : othersText ? (
        <span className="mt-1 block truncate text-[11px] leading-tight text-muted" title={`Other judges: ${othersText}`}>
          {othersText}
        </span>
      ) : null}
    </label>
  );
}
