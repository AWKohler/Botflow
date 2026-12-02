'use client';

/**
 * Awards: their titles, who wins each, and whether contestants can see the
 * winner yet. Titles and winners are saved together; revealing is its own
 * switch per award.
 */
import { useState, type FormEvent } from 'react';
import { Plus, Trash2, Trophy } from 'lucide-react';
import type { HackathonAward } from '@/db/schema';
import type { AdminSubmission } from '@/lib/hackathon/admin-types';
import type { HackathonStatus } from '@/lib/hackathon/shared';
import { Button } from '@/components/ui/button';
import { Select, TextInput } from '@/components/ui/field';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/ui/toast';
import { adminApi } from './data';
import { Panel, Spinner, errorText, useDraft } from './lineup-parts';

interface Row {
  id: string;
  title: string;
  participantId: string | null;
}

const MAX_AWARDS = 12;

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    // An insecure origin has no randomUUID; any unique string will do.
    return `award-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

export function AwardsEditor({
  hackathonId,
  awards,
  submissions,
  status,
  onChanged,
}: {
  hackathonId: string;
  awards: HackathonAward[];
  /** Best first. */
  submissions: AdminSubmission[];
  status: HackathonStatus;
  onChanged: () => Promise<void>;
}) {
  const { toast } = useToast();
  const saved = awards ?? [];
  const server: Row[] = saved.map((a) => ({ id: a.id, title: a.title, participantId: a.participantId ?? null }));
  const draft = useDraft(server);
  const rows = draft.value;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealing, setRevealing] = useState<Record<string, boolean>>({});
  const top = submissions[0] ?? null;
  const hidesRevealed = rows.some((r) => {
    const stored = saved.find((a) => a.id === r.id);
    return Boolean(stored?.revealedAt) && (stored?.participantId ?? null) !== r.participantId;
  });

  const update = (id: string, patch: Partial<Row>) => {
    draft.set(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    setError(null);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const out = rows.map((r) => ({ id: r.id, title: r.title.trim(), participantId: r.participantId }));
    if (out.some((a) => !a.title || a.title.length > 60)) {
      setError('Give each award a title of up to 60 characters.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await adminApi(`/${hackathonId}/judging`, { method: 'PUT', body: { awards: out } });
      await onChanged();
      draft.reset();
      toast({ title: 'Awards saved' });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const reveal = async (awardId: string, revealed: boolean) => {
    setRevealing((prev) => ({ ...prev, [awardId]: revealed }));
    try {
      await adminApi(`/${hackathonId}/judging`, { method: 'PUT', body: { reveal: { awardId, revealed } } });
      await onChanged();
    } catch (err) {
      toast({ title: revealed ? 'Not revealed' : 'Still revealed', description: errorText(err) });
    } finally {
      setRevealing((prev) => {
        const rest = { ...prev };
        delete rest[awardId];
        return rest;
      });
    }
  };

  return (
    <Panel
      title="Awards"
      description="The stage reveals awards one by one, each with its big moment. Contestants see revealed winners on their Hackathon page once results are announced."
    >
      <form onSubmit={save}>
        {rows.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-[13px] text-muted">
            No awards yet. Add one to have something to announce.
          </p>
        ) : (
          <ul className="space-y-3">
            {rows.map((r, index) => {
              const stored = saved.find((a) => a.id === r.id) ?? null;
              const changed = !stored || stored.title !== r.title || (stored.participantId ?? null) !== r.participantId;
              const isRevealed = revealing[r.id] ?? Boolean(stored?.revealedAt);
              const known = r.participantId ? submissions.some((s) => s.participantId === r.participantId) : true;
              const cantReveal = changed ? 'Save the awards first.' : !stored?.participantId ? 'Pick a winner and save first.' : null;
              return (
                <li key={r.id} className="rounded-xl border border-border bg-bg p-3">
                  <div className="flex items-center gap-2">
                    <Trophy aria-hidden className="h-4 w-4 shrink-0 text-muted" strokeWidth={1.75} />
                    <TextInput
                      value={r.title}
                      maxLength={60}
                      onChange={(e) => update(r.id, { title: e.target.value })}
                      placeholder="Winner"
                      aria-label={`Award ${index + 1} title`}
                      className="min-w-0 flex-1"
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove ${r.title.trim() || `award ${index + 1}`}`}
                      onClick={() => {
                        draft.set(rows.filter((x) => x.id !== r.id));
                        setError(null);
                      }}
                    >
                      <Trash2 className="h-4 w-4" strokeWidth={1.75} />
                    </Button>
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <Select
                      value={r.participantId ?? ''}
                      onChange={(e) => update(r.id, { participantId: e.target.value || null })}
                      aria-label={`Winner of ${r.title.trim() || `award ${index + 1}`}`}
                    >
                      <option value="">No winner yet</option>
                      {submissions.map((s, rank) => (
                        <option key={s.participantId} value={s.participantId}>
                          {rank + 1}. {s.name} · {s.project?.name ?? 'Untitled project'} ({s.total})
                        </option>
                      ))}
                      {!known && r.participantId && <option value={r.participantId}>A contestant who is no longer in the submissions</option>}
                    </Select>
                    {index === 0 && top && (
                      <Button variant="outline" size="sm" disabled={r.participantId === top.participantId} onClick={() => update(r.id, { participantId: top.participantId })}>
                        Top score
                      </Button>
                    )}
                  </div>
                  <div className="mt-3 flex items-start justify-between gap-3 border-t border-border pt-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-fg">Revealed to contestants</div>
                      <div className="mt-0.5 text-xs leading-relaxed text-muted">
                        {cantReveal ??
                          (isRevealed
                            ? status === 'complete'
                              ? 'Contestants can see this winner now.'
                              : 'Contestants see this winner once you announce results.'
                            : 'Hidden from contestants.')}
                      </div>
                    </div>
                    <Switch
                      checked={isRevealed && !changed}
                      onChange={(next) => void reveal(r.id, next)}
                      disabled={cantReveal !== null || r.id in revealing}
                      aria-label={`${r.title.trim() || `Award ${index + 1}`}: revealed to contestants`}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={rows.length >= MAX_AWARDS}
            onClick={() => {
              draft.set([...rows, { id: newId(), title: rows.length === 0 ? 'Winner' : '', participantId: null }]);
              setError(null);
            }}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            Add award
          </Button>
          {submissions.length === 0 && <span className="text-xs text-muted">Winners are picked from the submissions.</span>}
        </div>

        {hidesRevealed && (
          <p className="mt-3 text-xs leading-relaxed text-warning">Changing a revealed award’s winner hides it again until you reveal the new one.</p>
        )}
        {error && (
          <p role="alert" className="mt-3 text-[13px] text-danger">
            {error}
          </p>
        )}

        {(draft.dirty || saving) && (
          <div className="mt-4 flex items-center gap-2 border-t border-border pt-4">
            <Button type="submit" disabled={saving}>
              {saving && <Spinner />}
              Save awards
            </Button>
            <Button
              variant="ghost"
              disabled={saving}
              onClick={() => {
                draft.reset();
                setError(null);
              }}
            >
              Discard
            </Button>
          </div>
        )}
      </form>
    </Panel>
  );
}
