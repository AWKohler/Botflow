'use client';

/**
 * The transcript: every message of a thread, with each assistant turn's
 * work shown as a timeline of steps.
 *
 * Steps are rendered from work items (src/lib/agent/work-items.ts). A turn
 * saved with them uses them as they are; an older turn, saved as bare tool
 * calls, is described on the spot from the tool's name and input. Either
 * way this file never asks which agent ran the turn.
 */
import { Fragment, useMemo } from 'react';
import { isToolUIPart, getToolName, type UIMessage } from 'ai';
import { CornerDownRight } from 'lucide-react';
import { Markdown } from '@/components/ui/markdown';
import { cn } from '@/lib/utils';
import type { SubagentStep } from '@/lib/agent/claude-code/translator';
import {
  FAILURE_PART,
  STEER_PART,
  TURN_PART,
  WORK_PART,
  type FailurePartData,
  type SteerPartData,
  type TurnPartData,
  type WorkPartData,
} from '@/lib/agent/stream-parts';
import {
  groupWorkItems,
  workItemFromToolPart,
  type ToolPartLike,
  type WorkItem,
} from '@/lib/agent/work-items';
import { QuestionPrompt, type QuestionAnswerPayload, type QuestionConfig } from '../QuestionPrompt';
import { ThinkingBlock } from '../ThinkingBlock';
import type { ThreadPerson } from '../ThreadsSheet';
import { TurnSummary } from './TurnSummary';
import { WorkGroupRow, WorkRow } from './WorkRow';

type Part = UIMessage['parts'][number];

/** Older turns saved a subagent's steps under this part name. */
const SUBAGENT_PART = 'data-claude-code-subagent';

function isHiddenPart(part: Part): boolean {
  if (isToolUIPart(part) && getToolName(part) === 'endTurn') return true;
  // Data parts are read by id, not rendered where they sit — except a steer,
  // which belongs at the point the agent read it.
  if (part.type.startsWith('data-') && part.type !== STEER_PART) return true;
  if (part.type === 'step-start') return true;
  // Whitespace-only text would split a run of consecutive steps.
  if (part.type === 'text' && !part.text.trim()) return true;
  return false;
}

/* ------------------------------- subagents ------------------------------- */

function SubagentStepRow({ step }: { step: SubagentStep }) {
  if (step.kind === 'text') {
    return (
      <div className="min-w-0 break-words py-0.5 text-xs text-fg/80 [overflow-wrap:anywhere]">
        <Markdown content={step.text} />
      </div>
    );
  }
  if (step.kind === 'thinking') {
    return <div className="whitespace-pre-wrap break-words py-0.5 text-xs italic text-muted">{step.text}</div>;
  }
  const item =
    step.item ??
    workItemFromToolPart(
      step.toolName,
      {
        toolCallId: step.toolCallId,
        input: step.input,
        output: step.output,
        errorText: step.output,
        state: step.status === 'done' ? 'output-available' : step.status === 'error' ? 'output-error' : 'input-available',
      },
    );
  return <WorkRow item={item} rawInput={step.input} />;
}

function SubagentCard({ steps }: { steps: SubagentStep[] }) {
  if (steps.length === 0) return null;
  return (
    <div className="mb-1.5 ml-[26px] mt-0.5 space-y-0.5 border-l-2 border-border pl-3">
      {steps.map((step, i) => (
        <SubagentStepRow key={i} step={step} />
      ))}
    </div>
  );
}

/* -------------------------------- questions ------------------------------ */

function QuestionStep({
  projectId,
  callId,
  part,
}: {
  projectId: string;
  callId: string;
  part: ToolPartLike;
}) {
  const questions = ((part.input as { questions?: QuestionConfig[] } | undefined)?.questions ?? []) as QuestionConfig[];
  const pending = part.state === 'input-streaming' || part.state === 'input-available';
  const answer: QuestionAnswerPayload | undefined = (() => {
    // An errored call means the question was dismissed, timed out, or the
    // turn ended before anyone answered.
    if (part.state === 'output-error') return { kind: 'skip' };
    if (part.state !== 'output-available') return undefined;
    const o = part.output as { answered?: boolean; selectedIds?: string[]; customText?: string | null; dismissed?: boolean } | null;
    if (!o) return undefined;
    if (o.dismissed || o.answered === false) return { kind: 'skip' };
    return {
      kind: questions[0]?.multiSelect ? 'multi' : 'single',
      selectedIds: o.selectedIds ?? [],
      text: o.customText ?? undefined,
    };
  })();
  const post = (body: Record<string, unknown>) =>
    fetch(`/api/projects/${encodeURIComponent(projectId)}/chat/questions/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolCallId: callId, ...body }),
    });
  return (
    // `relative z-10` lifts the card above the timeline rail, so the card's
    // opaque background hides the line within its own bounds.
    <div className="relative z-10 my-2">
      <QuestionPrompt
        questions={questions}
        output={answer}
        disabled={!pending}
        onSubmit={async (picked) => {
          const first = questions[0];
          const labels = (picked.selectedIds ?? [])
            .map((id) => first?.options.find((o) => o.id === id)?.label)
            .filter((l): l is string => Boolean(l));
          await post({ selectedIds: picked.selectedIds ?? [], selectedLabels: labels, text: picked.text });
        }}
        onSkip={async () => {
          await post({ dismissed: true });
        }}
      />
    </div>
  );
}

/* ---------------------------------- steps -------------------------------- */

interface Step {
  item: WorkItem;
  part: ToolPartLike;
}

function StepList({
  steps,
  projectId,
  subagents,
  progress,
  latestTodoId,
}: {
  steps: Step[];
  projectId: string;
  subagents: Map<string, SubagentStep[]>;
  progress: Record<string, string>;
  /** The newest plan in the message is shown open; older ones are one line. */
  latestTodoId: string | null;
}) {
  const byId = new Map(steps.map((s) => [s.item.id, s]));
  return (
    <>
      {groupWorkItems(steps.map((s) => s.item)).map((entry) => {
        if (entry.kind === 'group') return <WorkGroupRow key={entry.id} group={entry} />;
        const step = byId.get(entry.id)!;
        if (entry.kind === 'question') {
          return <QuestionStep key={entry.id} projectId={projectId} callId={entry.id} part={step.part} />;
        }
        const nested = entry.kind === 'subagent' ? subagents.get(entry.id) : undefined;
        return (
          <WorkRow
            key={entry.id}
            item={entry}
            rawInput={step.part.input}
            liveOutput={progress[entry.id]}
            defaultOpen={entry.kind === 'todo_list' && entry.id === latestTodoId}
          >
            {nested && <SubagentCard steps={nested} />}
          </WorkRow>
        );
      })}
    </>
  );
}

/* -------------------------------- messages ------------------------------- */

function ContentPart({ part, onOpenImage }: { part: Part; onOpenImage: (src: string) => void }) {
  if (part.type === 'text') return <Markdown content={part.text} />;
  if (part.type === 'reasoning') {
    const rp = part as { type: 'reasoning'; text: string; state?: 'streaming' | 'done' };
    return <ThinkingBlock content={rp.text} state={rp.state} />;
  }
  if (part.type === STEER_PART) {
    const steer = (part as { data?: SteerPartData }).data;
    if (!steer?.text) return null;
    return (
      <div className="my-1.5 flex items-start gap-1.5 rounded-lg border border-border bg-elevated px-2.5 py-1.5 text-[13px] leading-snug">
        <CornerDownRight size={13} className="mt-[3px] shrink-0 text-muted" />
        <div className="min-w-0">
          <div className="text-[11px] text-muted">Sent while the agent was working</div>
          <div className="break-words text-fg [overflow-wrap:anywhere]">{steer.text}</div>
        </div>
      </div>
    );
  }
  if (
    part.type === 'file' &&
    'mediaType' in part &&
    typeof part.mediaType === 'string' &&
    part.mediaType.startsWith('image/') &&
    'url' in part &&
    typeof part.url === 'string'
  ) {
    const url = part.url;
    return (
      <button
        type="button"
        onClick={() => onOpenImage(url)}
        className="mt-1 inline-block overflow-hidden rounded-lg border border-border transition-opacity hover:opacity-90"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={url}
          alt={'filename' in part && typeof part.filename === 'string' ? part.filename : ''}
          className="h-16 w-16 object-cover"
          crossOrigin="anonymous"
        />
      </button>
    );
  }
  return null;
}

export interface TimelineUndo {
  /** The turn being undone right now, if any. */
  undoingTurnId: string | null;
  /** Why undo is unavailable (an agent is running). Null: available. */
  disabledReason: string | null;
  onUndo: (turnId: string, laterTurns: number) => void;
}

function AssistantMessage({
  message,
  projectId,
  turnOver,
  progress,
  onOpenImage,
  olderClass,
  laterTurns,
  undo,
  showFailure,
}: {
  message: UIMessage;
  projectId: string;
  /** The message's turn has ended, so a step with no result was interrupted. */
  turnOver: boolean;
  progress: Record<string, string>;
  onOpenImage: (src: string) => void;
  olderClass: string;
  /** Turns after this one in the chat (undoing this one hides them too). */
  laterTurns: number;
  undo: TimelineUndo | null;
  /** Show the turn's failure here (the newest turn's is shown as a banner). */
  showFailure: boolean;
}) {
  const view = useMemo(() => {
    const work = new Map<string, WorkItem>();
    const subagents = new Map<string, SubagentStep[]>();
    let turn: TurnPartData | null = null;
    let failure: FailurePartData['failure'] | null = null;
    for (const part of message.parts) {
      if (part.type === WORK_PART) {
        const item = (part as { data?: WorkPartData }).data?.item;
        if (item?.id) work.set(item.id, item);
      } else if (part.type === SUBAGENT_PART) {
        const d = (part as { data?: { parentToolUseId?: string; steps?: SubagentStep[] } }).data;
        if (d?.parentToolUseId) subagents.set(d.parentToolUseId, d.steps ?? []);
      } else if (part.type === TURN_PART) {
        turn = (part as { data?: TurnPartData }).data ?? null;
      } else if (part.type === FAILURE_PART) {
        failure = (part as { data?: FailurePartData }).data?.failure ?? null;
      }
    }
    // Runs of consecutive steps alternate with runs of text.
    const groups: Array<{ type: 'steps'; steps: Step[] } | { type: 'content'; parts: Part[] }> = [];
    let latestTodoId: string | null = null;
    for (const part of message.parts) {
      if (isHiddenPart(part)) continue;
      if (isToolUIPart(part)) {
        const tool = part as ToolPartLike;
        const id = tool.toolCallId ?? '';
        const item = work.get(id) ?? workItemFromToolPart(getToolName(part), tool, { turnOver });
        if (item.kind === 'todo_list') latestTodoId = item.id;
        const last = groups[groups.length - 1];
        if (last?.type === 'steps') last.steps.push({ item, part: tool });
        else groups.push({ type: 'steps', steps: [{ item, part: tool }] });
      } else {
        const last = groups[groups.length - 1];
        if (last?.type === 'content') last.parts.push(part);
        else groups.push({ type: 'content', parts: [part] });
      }
    }
    return { groups, subagents, turn, failure, latestTodoId };
  }, [message.parts, turnOver]);

  const { groups, subagents, turn, failure, latestTodoId } = view;
  const firstSteps = groups.findIndex((g) => g.type === 'steps');
  let lastSteps = -1;
  for (let i = groups.length - 1; i >= 0; i--) {
    if (groups[i].type === 'steps') {
      lastSteps = i;
      break;
    }
  }
  // One rail runs from the first step to the last; text between steps sits
  // beside it, text before and after spans the full width.
  const before = firstSteps < 0 ? groups : groups.slice(0, firstSteps);
  const timeline = firstSteps < 0 ? [] : groups.slice(firstSteps, lastSteps + 1);
  const after = firstSteps < 0 ? [] : groups.slice(lastSteps + 1);

  const content = (group: (typeof groups)[number], key: string) =>
    group.type === 'content'
      ? group.parts.map((part, i) => <ContentPart key={`${key}-${i}`} part={part} onOpenImage={onOpenImage} />)
      : null;

  return (
    <div className={cn('min-w-0 max-w-full overflow-hidden break-words px-1 py-1 text-base leading-[1.6] [overflow-wrap:anywhere]', olderClass)}>
      {before.map((group, i) => (
        <div key={`pre-${i}`}>{content(group, `pre-${i}`)}</div>
      ))}

      {timeline.length > 0 && (
        <div className="relative">
          <div className="absolute bottom-0 left-[6px] top-[14px] w-px bg-border" />
          {timeline.map((group, i) =>
            group.type === 'steps' ? (
              <div key={`tl-${i}`} className={i === timeline.length - 1 ? 'pb-2' : ''}>
                <StepList
                  steps={group.steps}
                  projectId={projectId}
                  subagents={subagents}
                  progress={progress}
                  latestTodoId={latestTodoId}
                />
              </div>
            ) : (
              <div key={`tl-${i}`} className="py-1 pl-6">
                {content(group, `tl-${i}`)}
              </div>
            ),
          )}
        </div>
      )}

      {after.map((group, i) => (
        <div key={`post-${i}`}>{content(group, `post-${i}`)}</div>
      ))}

      {showFailure && failure && failure.class !== 'stopped' && (
        <div className="mt-1.5 rounded-lg border border-danger-border bg-danger-soft px-2.5 py-1.5 text-[13px] leading-snug text-fg">
          {failure.message}
        </div>
      )}

      {turn && (
        <TurnSummary
          turn={turn}
          undoLabel={undo ? (laterTurns === 0 ? 'Undo' : 'Rewind to here') : undefined}
          undoDisabledReason={undo?.disabledReason}
          undoing={undo?.undoingTurnId === turn.turnId}
          onUndo={undo ? () => undo.onUndo(turn.turnId, laterTurns) : undefined}
        />
      )}
    </div>
  );
}

export function MessageTimeline({
  messages,
  projectId,
  currentSegmentId,
  segmentOf,
  me,
  people,
  busy,
  progress,
  onOpenImage,
  undo,
}: {
  messages: UIMessage[];
  projectId: string;
  currentSegmentId: string | null;
  /** The conversation segment a message belongs to, when known. */
  segmentOf: (messageId: string) => string | undefined;
  me: string | null;
  people: Record<string, ThreadPerson>;
  /** An agent is working on the newest turn. */
  busy: boolean;
  /** Live output of running commands, by tool call id. */
  progress: Record<string, string>;
  onOpenImage: (src: string) => void;
  undo: TimelineUndo | null;
}) {
  // How many assistant turns follow each message (for "Rewind to here").
  const turnsAfter = useMemo(() => {
    const out = new Array<number>(messages.length).fill(0);
    let count = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      out[i] = count;
      if (messages[i].role === 'assistant') count += 1;
    }
    return out;
  }, [messages]);

  return (
    <>
      {messages.map((m, idx) => {
        const segment = segmentOf(m.id) ?? currentSegmentId ?? null;
        const previous = idx > 0 ? (segmentOf(messages[idx - 1].id) ?? currentSegmentId ?? null) : null;
        const divider =
          idx > 0 && segment && previous && segment !== previous ? (
            <div className="flex items-center gap-2 px-2 py-1 text-[11px] uppercase tracking-wider text-muted">
              <div className="h-px flex-1 bg-border" />
              <span>{segment === currentSegmentId ? 'New conversation' : 'Previous conversation'}</span>
              <div className="h-px flex-1 bg-border" />
            </div>
          ) : null;
        const older = Boolean(currentSegmentId && segment && segment !== currentSegmentId);
        const olderClass = older ? 'opacity-60' : '';
        const isLast = idx === messages.length - 1;

        if (m.role === 'assistant') {
          return (
            <Fragment key={m.id}>
              {divider}
              <AssistantMessage
                message={m}
                projectId={projectId}
                turnOver={!(isLast && busy)}
                progress={progress}
                onOpenImage={onOpenImage}
                olderClass={olderClass}
                laterTurns={turnsAfter[idx]}
                // Only turns of the current conversation can be undone.
                undo={older ? null : undo}
                showFailure={!isLast}
              />
            </Fragment>
          );
        }

        const visible = m.parts.filter((part) => !isHiddenPart(part));
        const firstText = visible.find((p) => p.type === 'text') as { type: 'text'; text: string } | undefined;
        // System notes (a GitHub link, a finished modal) are a quiet chip,
        // not a message from the user.
        if (firstText && firstText.text.trimStart().startsWith('[system-note]')) {
          return (
            <Fragment key={m.id}>
              {divider}
              <div className={cn('rounded-lg border border-border/60 bg-elevated/40 px-2.5 py-1.5 text-[11px] text-muted', olderClass)}>
                {firstText.text.replace(/^\s*\[system-note\]\s*/, '')}
              </div>
            </Fragment>
          );
        }
        // Shared threads: name the author of someone else's prompt.
        const authorId = (m as { userId?: string | null }).userId ?? null;
        const author = authorId && me && authorId !== me ? (people[authorId] ?? { name: 'A member', initials: '?' }) : null;
        return (
          <Fragment key={m.id}>
            {divider}
            {author && (
              <div className={cn('-mb-1.5 flex items-center gap-1.5 px-1 text-[11px] text-muted', olderClass)}>
                <span className="flex size-4 items-center justify-center rounded-full bg-soft text-[11px] font-semibold text-fg">
                  {author.initials}
                </span>
                {author.name}
              </div>
            )}
            <div
              className={cn(
                'min-w-0 max-w-full overflow-hidden break-words rounded-xl border border-border bg-elevated px-3.5 py-2.5 text-base leading-[1.6] [overflow-wrap:anywhere]',
                olderClass,
              )}
            >
              {visible.map((part, i) => (
                <ContentPart key={i} part={part} onOpenImage={onOpenImage} />
              ))}
            </div>
          </Fragment>
        );
      })}
    </>
  );
}
