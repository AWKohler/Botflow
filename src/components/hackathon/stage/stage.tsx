'use client';

/**
 * The stage: the full-screen display the organizer projects for the whole
 * event. It follows the hackathon's status from scene to scene (lobby, the
 * clock, time's up, the submissions, the awards) and the organizer can take
 * over from the keyboard. Nothing on it is private: names, projects and the
 * clock, never money.
 */
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { adminApi, useAdminJudging, useAdminLive } from '@/components/hackathon/admin/data';
import { StageBackdrop, type BackdropHandle } from './backdrop';
import { ControlBar, HelpOverlay } from './controls';
import { useFullscreen, usePointerActivity, usePrefersReducedMotion, useServerOffset, useStageClock } from './hooks';
import {
  SCENES,
  activeContestants,
  ceremonyOrder,
  countPrompts,
  heatFor,
  nextAwardStep,
  previousAwardStep,
  sceneForStatus,
  slidesFrom,
  stableOrder,
  tickerItems,
  type AwardStep,
  type SceneId,
} from './model';
import { Quiet, StageBrand, useMounted } from './parts';
import { AwardsScene, SUSPENSE_SECONDS } from './scenes/awards';
import { EndedScene } from './scenes/ended';
import { LiveScene } from './scenes/live';
import { LobbyScene } from './scenes/lobby';
import { ShowcaseScene, useProjectWaker } from './scenes/showcase';
import './stage.css';

const FIRST_STEP: AwardStep = { index: 0, phase: 'title' };

/** Typing in a field (there are none on the stage today) must never drive the show. */
function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

export function HackathonStage({ hackathonId }: { hackathonId: string }) {
  const live = useAdminLive(hackathonId, 3_000);
  const judging = useAdminJudging(hackathonId, 5_000);
  const mounted = useMounted();
  const reducedMotion = usePrefersReducedMotion();
  const animate = !reducedMotion;

  const rootRef = useRef<HTMLDivElement>(null);
  const backdrop = useRef<BackdropHandle>(null);
  const pointer = usePointerActivity();
  const { fullscreen, toggle: toggleFullscreen } = useFullscreen();
  const waker = useProjectWaker(hackathonId);

  const hackathon = live.data?.hackathon ?? null;
  const offset = useServerOffset(live.data?.serverNow);
  const { clock, read } = useStageClock(hackathon, offset);
  const status = clock?.status ?? hackathon?.status ?? null;

  // --- Which scene ---------------------------------------------------------
  const [manual, setManual] = useState<SceneId | null>(null);
  const scene: SceneId | null = manual ?? (status ? sceneForStatus(status) : null);
  const [showPrompts, setShowPrompts] = useState(false);
  const [showScores, setShowScores] = useState(false);
  const [help, setHelp] = useState(false);

  /** Give the keyboard back to the stage (after a click on the bar, or out of a project's frame). */
  const takeKeys = useCallback(() => rootRef.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    if (mounted) takeKeys();
  }, [mounted, scene, takeKeys]);

  // --- The clock's moods ---------------------------------------------------
  const heat = clock ? heatFor(clock.running, clock.remainingMs) : 'cool';
  const second = clock ? Math.ceil(clock.remainingMs / 1000) : 0;

  // The last minute has a heartbeat.
  useEffect(() => {
    if (scene === 'live' && heat === 'hot' && clock?.running) backdrop.current?.beat(second <= 10 ? 1 : 0.55);
  }, [scene, heat, second, clock?.running]);

  // Time running out while the stage is watching gets its moment, once.
  const lastStatus = useRef<string | null>(null);
  useEffect(() => {
    if (!status) return;
    if (lastStatus.current === 'live' && status === 'ended' && !manual) backdrop.current?.celebrate('timesup');
    lastStatus.current = status;
  }, [status, manual]);

  // --- Showcase: one submission per slide ----------------------------------
  const fresh = useMemo(() => slidesFrom(live.data, judging.data), [live.data, judging.data]);
  // The order the room has seen stays put while scores come in.
  const orderRef = useRef<string[]>([]);
  const slides = useMemo(() => {
    orderRef.current = stableOrder(orderRef.current, fresh.map((s) => s.participantId));
    const byId = new Map(fresh.map((s) => [s.participantId, s]));
    return orderRef.current.flatMap((id) => byId.get(id) ?? []);
  }, [fresh]);
  const [slideIndex, setSlideIndex] = useState(0);
  const [direction, setDirection] = useState<1 | -1>(1);
  const slideAt = Math.min(slideIndex, Math.max(0, slides.length - 1));

  // --- Awards: title, suspense, reveal -------------------------------------
  const awards = useMemo(
    () => (live.data && hackathon ? ceremonyOrder(hackathon.awards, live.data) : []),
    [live.data, hackathon],
  );
  const [step, setStep] = useState<AwardStep>(FIRST_STEP);
  /** "Next" is ignored until this time: a double press must not skip past a winner. */
  const holdUntil = useRef(0);
  const [replay, setReplay] = useState(0);
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const revealedIds = useMemo(() => {
    const ids = new Set(seen);
    for (const award of awards) if (award.revealed) ids.add(award.id);
    return ids;
  }, [seen, awards]);
  const shuffleNames = useMemo(() => {
    const names = slides.map((s) => s.name);
    return names.length ? names : (live.data ? activeContestants(live.data).map((p) => p.name) : []);
  }, [slides, live.data]);
  const award = scene === 'awards' ? (awards[step.index] ?? null) : null;
  const awardId = award?.id ?? null;
  const awardRevealed = award?.revealed ?? false;
  const phase = award ? step.phase : null;

  const refreshLive = live.refresh;
  const refreshJudging = judging.refresh;
  // The reveal: the room sees it, the effect fires, and contestants' own
  // pages get the result.
  useEffect(() => {
    if (phase !== 'reveal' || !awardId) return;
    // The name gets its moment before another press can move on.
    holdUntil.current = performance.now() + 1600;
    backdrop.current?.celebrate('victory');
    setSeen((prev) => (prev.has(awardId) ? prev : new Set(prev).add(awardId)));
    // Only the real ceremony publishes a winner: stepping through the awards
    // before results are announced is a rehearsal, and must not put winners
    // on contestants' pages the moment they are.
    if (awardRevealed || status !== 'complete') return;
    adminApi(`/${hackathonId}/judging`, { method: 'PUT', body: { reveal: { awardId, revealed: true } } })
      .then(() => Promise.all([refreshLive(), refreshJudging()]))
      .catch((err: unknown) => console.error('[stage] could not mark the award revealed:', err));
    // `awardRevealed` flips as a result of this very call: it must not re-run it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, awardId, replay, hackathonId, refreshLive, refreshJudging]);

  // --- The backdrop follows the scene --------------------------------------
  useEffect(() => {
    const fx = backdrop.current;
    if (!fx) return;
    const warmth = scene === 'live' ? (heat === 'hot' ? 1 : heat === 'warm' ? 0.6 : 0) : 0;
    const revealing = scene === 'awards' && phase === 'reveal';
    fx.setMood({
      warmth,
      energy: scene === 'showcase' ? 0.35 : scene === 'ended' ? 0.6 : revealing ? 1 : 0.8,
      dim: scene === 'showcase' ? 0.75 : 0,
      rays: revealing ? 1 : 0,
      centerY: 0.56,
    });
    fx.setSuspense(scene === 'awards' && phase === 'suspense', SUSPENSE_SECONDS);
    // A project fills the screen in the showcase: the layer behind barely shows.
    fx.setThrottled(scene === 'showcase');
  }, [scene, heat, phase, replay, mounted]);

  // --- Driving the show ----------------------------------------------------
  const canStep = scene === 'showcase' ? slides.length > 1 : scene === 'awards' ? awards.length > 0 : false;
  const canReplay = scene === 'ended' || (scene === 'awards' && Boolean(award));

  const next = useCallback(() => {
    const now = performance.now();
    if (now < holdUntil.current) return;
    holdUntil.current = now + 180;
    if (scene === 'showcase') {
      setDirection(1);
      setSlideIndex((i) => Math.min(slides.length - 1, Math.min(i, slides.length - 1) + 1));
    } else if (scene === 'awards') {
      setStep((s) => nextAwardStep(s, awards.length));
    }
  }, [scene, slides.length, awards.length]);

  const previous = useCallback(() => {
    if (scene === 'showcase') {
      setDirection(-1);
      setSlideIndex((i) => Math.max(0, Math.min(i, slides.length - 1) - 1));
    } else if (scene === 'awards') {
      setStep((s) => previousAwardStep(s, awards.length));
    }
  }, [scene, slides.length, awards.length]);

  const replayEffect = useCallback(() => {
    if (scene === 'ended') backdrop.current?.celebrate('timesup');
    else if (scene === 'awards') setReplay((n) => n + 1);
  }, [scene]);

  // The ceremony keeps its place across scene changes: after showing the
  // winner's project in the showcase, "5" comes back to where it left off.
  const pickScene = useCallback((picked: SceneId | null) => setManual(picked), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A held key repeats: one press is one step. Modifier chords are the browser's (Cmd+R reloads).
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      const key = event.key;
      if (key === 'Escape') {
        setHelp(false);
        return;
      }
      // PageDown and PageUp are what a presenter's clicker sends.
      if (key === ' ' || key === 'Enter' || key === 'ArrowRight' || key === 'PageDown') {
        // A focused button answers Space and Enter itself.
        if ((key === ' ' || key === 'Enter') && (event.target as HTMLElement | null)?.closest?.('button, a')) return;
        event.preventDefault();
        next();
      } else if (key === 'ArrowLeft' || key === 'PageUp') {
        event.preventDefault();
        previous();
      } else if (key >= '1' && key <= '5') {
        pickScene(SCENES[Number(key) - 1]);
      } else if (key === '0' || key === 'a' || key === 'A') {
        pickScene(null);
      } else if (key === 'f' || key === 'F') {
        toggleFullscreen();
      } else if (key === 'r' || key === 'R') {
        replayEffect();
      } else if (key === 'p' || key === 'P') {
        setShowPrompts((on) => !on);
      } else if (key === 's' || key === 'S') {
        setShowScores((on) => !on);
      } else if (key === 'h' || key === 'H' || key === '?') {
        setHelp((on) => !on);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, previous, pickScene, toggleFullscreen, replayEffect]);

  const contestants = useMemo(() => (live.data ? activeContestants(live.data) : []), [live.data]);
  const ticker = useMemo(() => (live.data ? tickerItems(live.data.events) : []), [live.data]);
  const prompts = useMemo(() => (live.data ? countPrompts(live.data.events) : 0), [live.data]);

  let body: React.ReactNode = null;
  if (!mounted) {
    body = null;
  } else if (!live.data || !hackathon) {
    body = live.loading ? (
      <Quiet title="Setting the stage…" />
    ) : (
      <Quiet title="The stage couldn't load this hackathon">
        {live.error ?? 'It may have been deleted.'}{' '}
        <Link href={`/hackathon-admin/${hackathonId}`} className="underline underline-offset-4">
          Back to the dashboard
        </Link>
      </Quiet>
    );
  } else if (scene === 'lobby') {
    body = <LobbyScene hackathon={hackathon} contestants={contestants} host={window.location.host} animate={animate} />;
  } else if (scene === 'live' && clock) {
    body = (
      <LiveScene
        hackathon={hackathon}
        clock={clock}
        read={read}
        totals={live.data.totals}
        prompts={prompts}
        ticker={ticker}
        showPrompts={showPrompts}
        heat={heat}
        animate={animate}
      />
    );
  } else if (scene === 'ended') {
    body = <EndedScene hackathon={hackathon} contestants={contestants} animate={animate} />;
  } else if (scene === 'showcase') {
    body = (
      <ShowcaseScene
        slides={slides}
        index={slideAt}
        direction={direction}
        showScores={showScores}
        waker={waker}
        loading={judging.loading && !judging.data}
        onTakeKeys={takeKeys}
        animate={animate}
      />
    );
  } else if (scene === 'awards') {
    body = (
      <AwardsScene
        awards={awards}
        step={step}
        replay={replay}
        shuffleNames={shuffleNames}
        revealedIds={revealedIds}
        onSuspenseDone={() => setStep((s) => (s.phase === 'suspense' ? { index: s.index, phase: 'reveal' } : s))}
        animate={animate}
      />
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className={`stg-root font-sans${pointer.active ? '' : ' stg-idle'}`}
      data-heat={scene === 'live' ? heat : 'cool'}
    >
      <StageBackdrop ref={backdrop} reducedMotion={reducedMotion} />
      {/* In the showcase the project is the picture: the brand sits in the slide's own header. */}
      {scene !== 'showcase' && (
        // The lobby's headline is the name already; an announcement takes the top of the scenes that show one.
        <StageBrand name={scene === 'lobby' || (scene !== 'awards' && hackathon?.announcement) ? null : hackathon?.name} />
      )}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={scene ?? 'loading'}
          className="stg-scene"
          initial={animate ? { opacity: 0, scale: 0.985 } : false}
          animate={{ opacity: 1, scale: 1 }}
          exit={animate ? { opacity: 0, scale: 1.01 } : { opacity: 0 }}
          transition={{ duration: animate ? 0.5 : 0.15, ease: [0.22, 1, 0.36, 1] }}
        >
          {body}
        </motion.div>
      </AnimatePresence>
      <ControlBar
        visible={pointer.active || help}
        scene={scene}
        automatic={manual === null}
        canStep={canStep}
        fullscreen={fullscreen}
        showPrompts={showPrompts}
        showScores={showScores}
        canReplay={canReplay}
        dashboardHref={`/hackathon-admin/${hackathonId}`}
        onPrev={previous}
        onNext={next}
        onScene={pickScene}
        onFullscreen={toggleFullscreen}
        onHelp={() => setHelp((on) => !on)}
        onReplay={replayEffect}
        onTogglePrompts={() => setShowPrompts((on) => !on)}
        onToggleScores={() => setShowScores((on) => !on)}
        onHold={pointer.hold}
        after={takeKeys}
      />
      <HelpOverlay open={help} onClose={() => setHelp(false)} />
    </div>
  );
}
