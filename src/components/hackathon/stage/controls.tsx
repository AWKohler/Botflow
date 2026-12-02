'use client';

/** The organizer's controls: a bar that appears when the mouse moves, and the key list. */
import type { MouseEvent, ReactNode } from 'react';
import Link from 'next/link';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  LayoutDashboard,
  Maximize,
  MessageSquareQuote,
  Minimize,
  RotateCcw,
  Sigma,
  X,
} from 'lucide-react';
import { SCENES, SCENE_LABEL, type SceneId } from './model';

export const KEYMAP: readonly { keys: string[]; does: string }[] = [
  { keys: ['Space', 'Enter', '→'], does: 'Next step: next slide, or the next beat of an award' },
  { keys: ['←'], does: 'Previous step' },
  { keys: ['1', '2', '3', '4', '5'], does: "Lobby, Live, Time's up, Showcase, Awards" },
  { keys: ['A', '0'], does: 'Back to automatic: follow the hackathon’s status' },
  { keys: ['F'], does: 'Fullscreen' },
  { keys: ['R'], does: 'Replay the current effect' },
  { keys: ['P'], does: 'Show or hide prompt excerpts in the ticker' },
  { keys: ['S'], does: 'Show or hide scores in the showcase' },
  { keys: ['H', '?'], does: 'Show or hide this list' },
  { keys: ['Esc'], does: 'Close this list' },
];

function BarButton({
  label,
  onAct,
  after,
  pressed,
  disabled,
  children,
  text,
}: {
  label: string;
  onAct: () => void;
  /** Runs after a click made with the pointer: hands the keyboard back to the stage. */
  after: () => void;
  pressed?: boolean;
  disabled?: boolean;
  children?: ReactNode;
  text?: string;
}) {
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    onAct();
    // detail is 0 for a keyboard "click": leave focus where a keyboard user put it.
    if (event.detail > 0) after();
  };
  return (
    <button
      type="button"
      className="stg-bar-btn"
      data-text={text ? true : undefined}
      aria-label={text ? undefined : label}
      aria-pressed={pressed}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
      {text}
    </button>
  );
}

export function ControlBar({
  visible,
  scene,
  automatic,
  canStep,
  fullscreen,
  showPrompts,
  showScores,
  canReplay,
  dashboardHref,
  onPrev,
  onNext,
  onScene,
  onFullscreen,
  onHelp,
  onReplay,
  onTogglePrompts,
  onToggleScores,
  onHold,
  after,
}: {
  visible: boolean;
  scene: SceneId | null;
  /** The scene follows the hackathon's status (no manual pick). */
  automatic: boolean;
  canStep: boolean;
  fullscreen: boolean;
  showPrompts: boolean;
  showScores: boolean;
  canReplay: boolean;
  dashboardHref: string;
  onPrev: () => void;
  onNext: () => void;
  onScene: (scene: SceneId | null) => void;
  onFullscreen: () => void;
  onHelp: () => void;
  onReplay: () => void;
  onTogglePrompts: () => void;
  onToggleScores: () => void;
  /** Keep the bar up while the pointer or focus is on it. */
  onHold: (on: boolean) => void;
  after: () => void;
}) {
  return (
    <div
      className="stg-bar"
      data-visible={visible || undefined}
      // Hidden means out of the tab order too: a stray Tab mid-show must not land on an invisible button.
      inert={!visible}
      role="toolbar"
      aria-label="Stage controls"
      onPointerEnter={() => onHold(true)}
      onPointerLeave={() => onHold(false)}
      onFocus={() => onHold(true)}
      onBlur={() => onHold(false)}
    >
      <Link href={dashboardHref} className="stg-bar-btn" data-text aria-label="Back to the dashboard" title="Back to the dashboard">
        <LayoutDashboard aria-hidden="true" />
        <span className="stg-bar-wide">Dashboard</span>
      </Link>
      <span className="stg-bar-rule" />
      <BarButton label="Previous (←)" onAct={onPrev} after={after} disabled={!canStep}>
        <ChevronLeft aria-hidden="true" />
      </BarButton>
      <BarButton label="Next (Space)" onAct={onNext} after={after} disabled={!canStep}>
        <ChevronRight aria-hidden="true" />
      </BarButton>
      <span className="stg-bar-rule" />
      <div className="stg-bar-scenes" role="group" aria-label="Scene">
        {SCENES.map((id, i) => (
          <BarButton key={id} label={`${SCENE_LABEL[id]} (${i + 1})`} text={SCENE_LABEL[id]} onAct={() => onScene(id)} after={after} pressed={scene === id} />
        ))}
        <BarButton label="Follow the hackathon's status (A)" text="Auto" onAct={() => onScene(null)} after={after} pressed={automatic} />
      </div>
      <span className="stg-bar-rule" />
      {scene === 'live' ? (
        <BarButton label="Prompt excerpts in the ticker (P)" onAct={onTogglePrompts} after={after} pressed={showPrompts}>
          <MessageSquareQuote aria-hidden="true" />
        </BarButton>
      ) : null}
      {scene === 'showcase' ? (
        <BarButton label="Scores (S)" onAct={onToggleScores} after={after} pressed={showScores}>
          <Sigma aria-hidden="true" />
        </BarButton>
      ) : null}
      {canReplay ? (
        <BarButton label="Replay the effect (R)" onAct={onReplay} after={after}>
          <RotateCcw aria-hidden="true" />
        </BarButton>
      ) : null}
      <BarButton label="Fullscreen (F)" onAct={onFullscreen} after={after} pressed={fullscreen}>
        {fullscreen ? <Minimize aria-hidden="true" /> : <Maximize aria-hidden="true" />}
      </BarButton>
      <BarButton label="Keyboard shortcuts (H)" onAct={onHelp} after={after}>
        <CircleHelp aria-hidden="true" />
      </BarButton>
    </div>
  );
}

export function HelpOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="help"
          className="stg-help-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Keyboard shortcuts"
            className="stg-help"
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="stg-help-head">
              <h2>Running the stage</h2>
              <button type="button" className="stg-bar-btn" onClick={onClose} aria-label="Close">
                <X aria-hidden="true" />
              </button>
            </div>
            <dl className="stg-help-list">
              {KEYMAP.map((row) => (
                <div key={row.does} className="stg-help-row">
                  <dt>
                    {row.keys.map((key) => (
                      <kbd key={key}>{key}</kbd>
                    ))}
                  </dt>
                  <dd>{row.does}</dd>
                </div>
              ))}
            </dl>
            <p className="stg-help-note">
              While you are clicking inside a project in the showcase, the keys go to that project. Click the bar above it to take them back.
            </p>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
