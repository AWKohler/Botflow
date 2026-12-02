'use client';

/**
 * The layer behind every scene. Tries the WebGL engine (loaded on demand so
 * the rest of the admin never downloads three.js); if WebGL can't be had, the
 * context is lost, or the viewer prefers reduced motion, a CSS backdrop does
 * the same jobs more quietly. The stage talks to both through one handle.
 */
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { CelebrationKind, FxMood, StageFx } from './fx/engine';

export interface BackdropHandle {
  setMood(mood: Partial<FxMood>): void;
  setSuspense(on: boolean, seconds?: number): void;
  beat(strength?: number): void;
  celebrate(kind: CelebrationKind): void;
  setThrottled(on: boolean): void;
}

type Mode = 'loading' | 'webgl' | 'css';

interface Look {
  warmth: number;
  dim: number;
  rays: number;
  suspense: boolean;
}

interface Wanted {
  mood: Partial<FxMood>;
  suspense: boolean;
  suspenseSeconds: number;
  throttled: boolean;
  /** A celebration asked for before the engine finished loading. */
  pending: CelebrationKind | null;
}

const PAPER = ['#1d52f1', '#8aa6ff', '#ffffff', '#ffd166', '#ff4fa3', '#35d0ff'];

/** Repeatable scatter, so a burst needs no state and no Math.random in render. */
function scatter(i: number, salt: number): number {
  const x = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function CssBurst({ kind, still }: { kind: CelebrationKind; still: boolean }) {
  const pieces = useMemo(() => {
    const count = still ? 26 : kind === 'victory' ? 72 : 36;
    return Array.from({ length: count }, (_, i) => ({
      left: `${(scatter(i, 1) * 100).toFixed(2)}%`,
      top: still ? `${(8 + scatter(i, 5) * 60).toFixed(2)}%` : undefined,
      background: PAPER[i % PAPER.length],
      animationDelay: `${(scatter(i, 2) * (still ? 0.4 : 1.6)).toFixed(2)}s`,
      animationDuration: still ? '3.6s' : `${(3.2 + scatter(i, 3) * 2.4).toFixed(2)}s`,
      '--drift': `${((scatter(i, 4) - 0.5) * 24).toFixed(1)}vw`,
      '--spin': `${Math.round(360 + scatter(i, 6) * 900)}deg`,
    }));
  }, [kind, still]);
  return (
    <div className="stg-css-burst" data-still={still || undefined} data-kind={kind}>
      <div className="stg-css-flash" />
      {pieces.map((style, i) => (
        <span key={i} className="stg-css-paper" style={style as CSSProperties} />
      ))}
    </div>
  );
}

export const StageBackdrop = forwardRef<BackdropHandle, { reducedMotion: boolean }>(function StageBackdrop(
  { reducedMotion },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<StageFx | null>(null);
  const wanted = useRef<Wanted>({ mood: {}, suspense: false, suspenseSeconds: 4.5, throttled: false, pending: null });
  const [mode, setMode] = useState<Mode>('loading');
  const modeRef = useRef<Mode>(mode);
  modeRef.current = mode;
  const [look, setLook] = useState<Look>({ warmth: 0, dim: 0, rays: 0, suspense: false });
  const [burst, setBurst] = useState<{ id: number; kind: CelebrationKind } | null>(null);
  const burstCount = useRef(0);

  useEffect(() => {
    if (reducedMotion) {
      setMode('css');
      return;
    }
    let cancelled = false;
    let engine: StageFx | null = null;
    setMode('loading');
    import('./fx/engine')
      .then(({ createStageFx }) => {
        const host = hostRef.current;
        if (cancelled || !host) return;
        try {
          engine = createStageFx(host, {
            onContextLost: () => {
              if (!cancelled) setMode('css');
            },
            onContextRestored: () => {
              if (!cancelled) setMode('webgl');
            },
          });
        } catch {
          setMode('css');
          return;
        }
        const w = wanted.current;
        engine.setMood(w.mood);
        engine.setThrottled(w.throttled);
        if (w.suspense) engine.setSuspense(true, w.suspenseSeconds);
        engineRef.current = engine;
        setMode('webgl');
        if (w.pending) {
          engine.celebrate(w.pending);
          w.pending = null;
        }
      })
      .catch(() => {
        if (!cancelled) setMode('css');
      });
    return () => {
      cancelled = true;
      engineRef.current = null;
      engine?.dispose();
    };
  }, [reducedMotion]);

  useEffect(() => {
    if (!burst) return;
    const timer = setTimeout(() => setBurst((current) => (current?.id === burst.id ? null : current)), 7000);
    return () => clearTimeout(timer);
  }, [burst]);

  useImperativeHandle(
    ref,
    () => ({
      setMood(mood) {
        Object.assign(wanted.current.mood, mood);
        engineRef.current?.setMood(mood);
        setLook((prev) => {
          const next = {
            ...prev,
            warmth: mood.warmth ?? prev.warmth,
            dim: mood.dim ?? prev.dim,
            rays: mood.rays ?? prev.rays,
          };
          return next.warmth === prev.warmth && next.dim === prev.dim && next.rays === prev.rays ? prev : next;
        });
      },
      setSuspense(on, seconds = 4.5) {
        wanted.current.suspense = on;
        wanted.current.suspenseSeconds = seconds;
        engineRef.current?.setSuspense(on, seconds);
        setLook((prev) => (prev.suspense === on ? prev : { ...prev, suspense: on }));
      },
      beat(strength) {
        engineRef.current?.beat(strength);
      },
      celebrate(kind) {
        if (modeRef.current === 'webgl' && engineRef.current) engineRef.current.celebrate(kind);
        else if (modeRef.current === 'loading') wanted.current.pending = kind;
        else {
          burstCount.current += 1;
          setBurst({ id: burstCount.current, kind });
        }
      },
      setThrottled(on) {
        wanted.current.throttled = on;
        engineRef.current?.setThrottled(on);
      },
    }),
    [],
  );

  const style = { '--fx-warmth': look.warmth, '--fx-dim': look.dim } as CSSProperties;
  return (
    <div className="stg-backdrop" data-mode={mode} data-still={reducedMotion || undefined} style={style} aria-hidden="true">
      <div className="stg-ambient">
        <span className="stg-blob stg-blob-a" />
        <span className="stg-blob stg-blob-b" />
        <span className="stg-blob stg-blob-c" />
        <span className="stg-ambient-warm" />
      </div>
      <div ref={hostRef} className="stg-canvas-host" data-on={mode === 'webgl' || undefined} />
      {mode === 'css' && (
        <>
          <div className="stg-css-rays" data-on={look.rays > 0.4 || undefined} />
          <div className="stg-css-spot" data-on={look.suspense || undefined} />
          {burst && <CssBurst key={burst.id} kind={burst.kind} still={reducedMotion} />}
        </>
      )}
      <div className="stg-backdrop-dim" />
    </div>
  );
});
