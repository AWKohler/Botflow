'use client';

/**
 * Why the newest turn failed, with the action that fits the failure:
 * wait for a limit to reset (or have the turn resume by itself then),
 * reconnect an account, start a new chat when the conversation is too long,
 * or simply try again. The failure is classified by the translators
 * (src/lib/agent/failures.ts); nothing here reads error text.
 */
import { useEffect, useState } from 'react';
import type { AgentFailure } from '@/lib/agent/failures';
import { Banner, BannerAction } from './Banner';

/** "today at 3:40 PM", "tomorrow at 9:00 AM", "Tue at 3:40 PM". */
export function formatResetTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  return `${at.toLocaleDateString(undefined, { weekday: 'short' })} at ${time}`;
}

/** Re-render when a deadline passes, so "Resets at…" turns into "Try again". */
function usePassed(iso: string | undefined): boolean {
  const target = iso ? Date.parse(iso) : NaN;
  const [passed, setPassed] = useState(() => Number.isFinite(target) && target <= Date.now());
  useEffect(() => {
    if (!Number.isFinite(target)) {
      setPassed(false);
      return;
    }
    const left = target - Date.now();
    if (left <= 0) {
      setPassed(true);
      return;
    }
    setPassed(false);
    // setTimeout cannot hold more than ~24 days; a reset is never that far.
    const timer = setTimeout(() => setPassed(true), Math.min(left, 2_000_000_000));
    return () => clearTimeout(timer);
  }, [target]);
  return passed;
}

export function FailureBanner({
  failure,
  resumeAt,
  onRetry,
  onResumeAtReset,
  onNewChat,
  onOpenSettings,
  onDismiss,
}: {
  failure: AgentFailure;
  /** A resume is already scheduled for this time (it shows in the queue). */
  resumeAt: string | null;
  onRetry: () => void;
  /** Queue a "continue" that starts by itself when the limit resets. */
  onResumeAtReset: (resetAt: string) => void;
  onNewChat: () => void;
  onOpenSettings: () => void;
  onDismiss: () => void;
}) {
  const resetPassed = usePassed(failure.resetAt);
  const isLimit = failure.class === 'usage_limit';
  const tone = isLimit || failure.class === 'credits' ? 'warning' : 'danger';

  let second: React.ReactNode = null;
  if (isLimit) {
    if (resumeAt) second = `The agent will pick this up ${formatResetTime(resumeAt)}. Remove it from the queue below to cancel.`;
    else if (failure.resetAt) second = resetPassed ? 'The limit has reset.' : `Resets ${formatResetTime(failure.resetAt)}.`;
    else second = 'The reset time is not known. Try again later.';
  }

  const actions: React.ReactNode[] = [];
  if (isLimit) {
    if (failure.resetAt && !resetPassed && !resumeAt) {
      actions.push(
        <BannerAction key="resume" onClick={() => onResumeAtReset(failure.resetAt!)}>
          Resume when it resets
        </BannerAction>,
      );
    }
    if (resetPassed || !failure.resetAt) {
      actions.push(<BannerAction key="retry" onClick={onRetry}>Try again</BannerAction>);
    }
    actions.push(<BannerAction key="settings" onClick={onOpenSettings}>Usage and settings</BannerAction>);
  } else if (failure.class === 'credits') {
    actions.push(<BannerAction key="settings" onClick={onOpenSettings}>Usage and settings</BannerAction>);
  } else if (failure.class === 'auth') {
    actions.push(<BannerAction key="settings" onClick={onOpenSettings}>Open settings</BannerAction>);
  } else if (failure.class === 'context_overflow') {
    actions.push(<BannerAction key="new" onClick={onNewChat}>Start a new chat</BannerAction>);
  } else if (failure.retryable) {
    actions.push(<BannerAction key="retry" onClick={onRetry}>Try again</BannerAction>);
  }

  return (
    <Banner
      tone={tone}
      title={failure.message}
      details={failure.details}
      actions={actions.length > 0 ? actions : undefined}
      onDismiss={onDismiss}
    >
      {second}
    </Banner>
  );
}
