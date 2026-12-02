'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, AlertTriangle } from 'lucide-react';
import { buttonClass } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { PersistentWorkspace } from '@/components/persistent-workspace';
import { SandboxedWebWorkspace } from '@/components/sandboxed-web-workspace';
import { HackathonEditorBar } from '@/components/hackathon/participant/hackathon-editor-bar';
import type { ProjectPlatform, BackendType } from '@/lib/project-platform';

interface Props {
  projectId: string;
  initialPrompt?: string;
  platform?: ProjectPlatform;
  backendType?: BackendType;
}

/**
 * Routes a project to its workspace runtime by platform:
 *   - swift          → PersistentWorkspace (Vercel sandbox, iOS)
 *   - sandboxed-web  → SandboxedWebWorkspace ("Web", Vercel sandbox)
 *   - web (legacy)   → migrate the WebContainer project onto a sandbox, then
 *                      render it as a sandboxed-web project
 *
 * Vercel sandboxes run server-side, so the old WebContainer cross-origin
 * isolation reload and desktop-only device gate are no longer needed.
 *
 * A contestant in a running hackathon also gets its strip (the clock, the
 * way to submit) above whichever editor this is. The strip is a sibling that
 * renders nothing for everyone else, and the editors subtract its height
 * through `--hackathon-bar-height`, so the editor's own tree and sizing are
 * the same with or without it.
 */
export function IsolationGuard({ projectId, initialPrompt, platform, backendType }: Props) {
  return (
    <>
      <HackathonEditorBar projectId={projectId} />
      {platform === 'swift' ? (
        <PersistentWorkspace projectId={projectId} initialPrompt={initialPrompt} platform={platform} />
      ) : platform === 'web' ? (
        <WebContainerMigrationGate projectId={projectId} initialPrompt={initialPrompt} backendType={backendType} />
      ) : (
        <SandboxedWebWorkspace projectId={projectId} initialPrompt={initialPrompt} backendType={backendType} />
      )}
    </>
  );
}

/**
 * One-time, on-open migration of a legacy WebContainer project onto a Vercel
 * sandbox. Shows a loading state while the server restores the saved files into
 * a fresh sandbox, then hands off to the normal sandbox workspace. The POST is
 * idempotent, so retries (and double-opens) are safe.
 */
function WebContainerMigrationGate({
  projectId,
  initialPrompt,
  backendType,
}: {
  projectId: string;
  initialPrompt?: string;
  backendType?: BackendType;
}) {
  const [status, setStatus] = useState<'migrating' | 'done' | 'error'>('migrating');
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);

  const run = useCallback(async () => {
    setStatus('migrating');
    setError(null);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/migrate-to-sandbox`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Migration failed (${res.status})`);
      }
      setStatus('done');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Migration failed');
      setStatus('error');
    }
  }, [projectId]);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    run();
  }, [run]);

  if (status === 'done') {
    return (
      <SandboxedWebWorkspace projectId={projectId} initialPrompt={initialPrompt} backendType={backendType} />
    );
  }

  if (status === 'error') {
    return (
      <div className="flex min-h-[calc(100vh-var(--hackathon-bar-height,0px))] items-center justify-center bg-bg px-6 text-fg">
        <EmptyState
          icon={AlertTriangle}
          tone="danger"
          title="The upgrade didn’t finish"
          description={
            <>
              Something went wrong moving this project to the new sandbox runtime. Your files are safe.
              {error && <span className="mt-2 block break-words text-xs text-subtle">{error}</span>}
            </>
          }
          action={
            <button
              onClick={() => { startedRef.current = true; run(); }}
              className={buttonClass({ variant: 'primary' })}
            >
              Try again
            </button>
          }
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-[calc(100vh-var(--hackathon-bar-height,0px))] items-center justify-center bg-bg px-6 text-fg">
      <div className="flex max-w-sm flex-col items-center text-center">
        <Loader2 className="mb-4 h-5 w-5 animate-spin text-muted" />
        <h1 className="text-[15px] font-semibold">Upgrading this project…</h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted">
          We’re moving it to Botflow’s faster sandbox runtime. This happens once and only takes a moment.
        </p>
      </div>
    </div>
  );
}
