'use client';

/**
 * The judging criteria: what each submission is scored on, out of how many
 * points, and how much each counts. Scores are stored against a criterion's
 * id, so an existing one keeps its id when it is renamed.
 */
import { useRef, useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { AdminJudgingResponse } from '@/lib/hackathon/admin-types';
import { Button } from '@/components/ui/button';
import { TextInput } from '@/components/ui/field';
import { useToast } from '@/components/ui/toast';
import { adminApi } from './data';
import { Panel, Spinner, errorText, numberOrNull, useDraft } from './lineup-parts';

type Criterion = AdminJudgingResponse['criteria'][number];

interface Row {
  /** Stable while editing; the id for an existing criterion. */
  key: string;
  /** null = new: gets an id from its label when saved. */
  id: string | null;
  label: string;
  max: string;
  weight: string;
}

const MAX_CRITERIA = 8;

function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'criterion'
  );
}

export function CriteriaEditor({
  hackathonId,
  criteria,
  onSaved,
}: {
  hackathonId: string;
  criteria: Criterion[];
  onSaved: () => Promise<void>;
}) {
  const { toast } = useToast();
  const server: Row[] = (criteria ?? []).map((c) => ({ key: c.id, id: c.id, label: c.label, max: String(c.max), weight: String(c.weight) }));
  const draft = useDraft(server);
  const rows = draft.value;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const counter = useRef(0);

  const update = (key: string, patch: Partial<Row>) => {
    draft.set(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
    setError(null);
  };

  const removed = server.filter((s) => !rows.some((r) => r.id === s.id));
  const possible = rows.reduce((sum, r) => {
    const max = numberOrNull(r.max);
    const weight = numberOrNull(r.weight);
    return sum + (max != null && weight != null && Number.isFinite(max) && Number.isFinite(weight) ? max * weight : 0);
  }, 0);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const taken = new Set(rows.map((r) => r.id).filter((id): id is string => Boolean(id)));
    const out: Criterion[] = [];
    for (const r of rows) {
      const label = r.label.trim();
      const max = numberOrNull(r.max);
      const weight = numberOrNull(r.weight);
      if (!label || label.length > 40) {
        setError('Give each criterion a name of up to 40 characters.');
        return;
      }
      if (max == null || !Number.isFinite(max) || max < 1 || max > 100) {
        setError(`${label}: the most points is a number from 1 to 100.`);
        return;
      }
      if (weight == null || !Number.isFinite(weight) || weight < 0 || weight > 10) {
        setError(`${label}: the weight is a number from 0 to 10.`);
        return;
      }
      let id = r.id;
      if (!id) {
        const base = slug(label);
        id = base;
        for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
        taken.add(id);
      }
      out.push({ id, label, max, weight });
    }
    setSaving(true);
    setError(null);
    try {
      await adminApi(`/${hackathonId}`, { method: 'PATCH', body: { settings: { criteria: out } } });
      await onSaved();
      draft.reset();
      toast({ title: 'Criteria saved', description: 'Totals now follow the new criteria.' });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel title="Criteria" description="What each submission is scored on. A total is each criterion’s score times its weight, added up.">
      <form onSubmit={save}>
        <div className="grid grid-cols-[minmax(0,1fr)_4rem_4rem_auto] items-center gap-x-2 gap-y-2">
          <span className="text-xs font-medium text-muted">Name</span>
          <span className="text-xs font-medium text-muted">Points</span>
          <span className="text-xs font-medium text-muted">Weight</span>
          <span />
          {rows.map((r, index) => (
            <div key={r.key} className="contents">
              <TextInput
                value={r.label}
                maxLength={40}
                onChange={(e) => update(r.key, { label: e.target.value })}
                placeholder="Idea"
                aria-label={`Criterion ${index + 1} name`}
              />
              <TextInput
                inputMode="decimal"
                value={r.max}
                onChange={(e) => update(r.key, { max: e.target.value })}
                aria-label={`Criterion ${index + 1} most points`}
                className="px-2 text-center tabular-nums"
              />
              <TextInput
                inputMode="decimal"
                value={r.weight}
                onChange={(e) => update(r.key, { weight: e.target.value })}
                aria-label={`Criterion ${index + 1} weight`}
                className="px-2 text-center tabular-nums"
              />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${r.label.trim() || `criterion ${index + 1}`}`}
                disabled={rows.length <= 1}
                onClick={() => {
                  draft.set(rows.filter((x) => x.key !== r.key));
                  setError(null);
                }}
              >
                <Trash2 className="h-4 w-4" strokeWidth={1.75} />
              </Button>
            </div>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={rows.length >= MAX_CRITERIA}
            onClick={() => {
              counter.current += 1;
              draft.set([...rows, { key: `new-${counter.current}`, id: null, label: '', max: '10', weight: '1' }]);
              setError(null);
            }}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            Add criterion
          </Button>
          <span className="text-xs tabular-nums text-muted">
            {rows.length} of {MAX_CRITERIA} · best possible total {Math.round(possible * 100) / 100}
          </span>
        </div>

        {removed.length > 0 && (
          <p className="mt-3 text-xs leading-relaxed text-warning">
            Scores already given for {removed.map((c) => c.label).join(', ')} stop counting when you save.
          </p>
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
              Save criteria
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
