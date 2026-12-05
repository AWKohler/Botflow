'use client';

/**
 * The prompt box on the Hackathon page: the landing page's composer, built
 * for the hackathon. Platform tabs on top (only the ones the hackathon
 * allows), then the prompt, images, the lineup model the first thread runs,
 * the backend as the hackathon's rules allow, and a step to name the project
 * (its name is what the judges and the stage show).
 *
 * Everything chosen here is a request: /start?hackathon=<id> applies the
 * hackathon's rules again on the server (src/lib/hackathon/creation.ts).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { ArrowUp, Check, ChevronDown, Globe, Lock, Plus, Slash, X as IconX } from 'lucide-react';
import { Swift } from '@/components/icons/swift';
import { Button, chipClass } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, TextInput } from '@/components/ui/field';
import { popoverClass } from '@/components/ui/menu';
import { useToast } from '@/components/ui/toast';
import { checkDeviceSupport } from '@/lib/device';
import { processImageForUpload } from '@/lib/image-processing';
import { isManagedConvexEnabled, isSwiftPlatformEnabled } from '@/lib/project-platform';
import { cn } from '@/lib/utils';
import {
  hackathonAllowsPlatform,
  type HackathonModelPublic,
  type HackathonPublic,
} from '@/lib/hackathon/shared';
import { HackathonGlyph } from '../glyph';

/** The prompt travels in the address of /start; keep it well inside what browsers and proxies accept. */
const PROMPT_MAX = 4_000;
const NAME_MAX = 48;
const SWIFT_ORANGE = '#f46a13';
const DRAFT_KEY = 'botflow_hackathon_draft';
/** Where the editor picks up images attached before the project existed (same as the landing page). */
const PENDING_IMAGES_KEY = 'botflow_pending_images';

type Platform = 'sandboxed-web' | 'swift';
/** 'hackathon' = the hackathon's Convex account; the rest are the contestant's usual options. */
type BackendChoice = 'hackathon' | 'platform' | 'user' | 'none';

interface PendingImage {
  id: string;
  file: File;
  localUrl: string;
}

interface OwnOptions {
  loaded: boolean;
  managed: boolean;
  hasConvex: boolean;
}

export interface ComposerProps {
  event: HackathonPublic;
  /** Lineup entries switched on, in order. */
  models: HackathonModelPublic[];
  defaultModelId: string | null;
  /** Why nothing can be started right now (lobby, paused); null while the clock runs. */
  disabledReason: string | null;
}

export function HackathonComposer({ event, models, defaultModelId, disabledReason }: ComposerProps) {
  const { toast } = useToast();
  const promptId = useId();

  /* -------------------------------- platform -------------------------------- */

  const swiftOnSite = isSwiftPlatformEnabled();
  const platforms = useMemo<Platform[]>(() => {
    const list: Platform[] = [];
    if (hackathonAllowsPlatform(event.platforms, 'sandboxed-web')) list.push('sandboxed-web');
    if (swiftOnSite && hackathonAllowsPlatform(event.platforms, 'swift')) list.push('swift');
    return list;
  }, [event.platforms, swiftOnSite]);
  const [platformChoice, setPlatform] = useState<Platform>('sandboxed-web');
  const platform: Platform = platforms.includes(platformChoice) ? platformChoice : (platforms[0] ?? 'sandboxed-web');
  const frameColor = platform === 'swift' ? SWIFT_ORANGE : 'var(--sand-border)';
  const frameWidth = platform === 'swift' ? 2 : 1;

  /* --------------------------------- models --------------------------------- */

  const usable = models.filter((m) => !m.exhausted);
  const fallbackModel = usable.find((m) => m.id === defaultModelId) ?? usable[0] ?? null;
  // null: the hackathon's default, which follows the organizer's changes.
  const [picked, setPicked] = useState<string | null>(null);
  const pickedModel = usable.find((m) => m.id === picked) ?? null;
  const model = pickedModel ?? fallbackModel;

  /* --------------------------------- backend -------------------------------- */

  const own = event.databaseSource === 'own';
  const ownOptions = useOwnBackendOptions(own && event.backend !== 'off');
  const backendChoices = useMemo<BackendChoice[]>(() => {
    if (event.backend === 'off') return ['none'];
    const list: BackendChoice[] = [];
    if (!own) {
      if (event.providesConvex) list.push('hackathon');
    } else {
      if (ownOptions.managed) list.push('platform');
      list.push('user');
    }
    if (event.backend === 'optional') list.push('none');
    return list;
  }, [event.backend, event.providesConvex, own, ownOptions.managed]);
  const [backendChoice, setBackendChoice] = useState<BackendChoice | null>(null);
  const defaultBackend: BackendChoice | null = (() => {
    if (!own) return backendChoices[0] ?? null;
    if (!ownOptions.loaded) return null;
    if (backendChoices.includes('platform')) return 'platform';
    if (ownOptions.hasConvex) return 'user';
    return backendChoices.includes('none') ? 'none' : 'user';
  })();
  const backend = backendChoice && backendChoices.includes(backendChoice) ? backendChoice : defaultBackend;
  // Databases are the hackathon's, and it has none to give.
  const noDatabase = !own && event.backend !== 'off' && !event.providesConvex;
  const blockedReason =
    platforms.length === 0
      ? 'This hackathon is for Swift projects, and Swift isn’t available on Botflow right now.'
      : noDatabase && event.backend === 'required'
        ? 'The organizer hasn’t connected the hackathon’s database yet. You can start once they do.'
        : null;

  /* --------------------------------- prompt --------------------------------- */

  const [prompt, setPrompt] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // A draft survives a trip to connect Convex, and a reload.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(DRAFT_KEY);
      if (saved) setPrompt(saved.slice(0, PROMPT_MAX));
    } catch {}
  }, []);
  useEffect(() => {
    try {
      if (prompt) sessionStorage.setItem(DRAFT_KEY, prompt);
      else sessionStorage.removeItem(DRAFT_KEY);
    } catch {}
  }, [prompt]);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [prompt]);

  /* --------------------------------- images --------------------------------- */

  const [images, setImages] = useState<PendingImage[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imagesAllowed = Boolean(model?.supportsImages);
  const addImages = useCallback(async (files: File[]) => {
    const next = await Promise.all(
      files.map(async (file) => {
        const processed = await processImageForUpload(file);
        return { id: crypto.randomUUID(), file: processed, localUrl: URL.createObjectURL(processed) };
      }),
    );
    setImages((prev) => [...prev, ...next]);
  }, []);
  const removeImage = (id: string) =>
    setImages((prev) => {
      const gone = prev.find((i) => i.id === id);
      if (gone) URL.revokeObjectURL(gone.localUrl);
      return prev.filter((i) => i.id !== id);
    });

  /* ---------------------------------- send ---------------------------------- */

  const disabled = Boolean(disabledReason || blockedReason);
  const canSend = !disabled && (prompt.trim().length > 0 || images.length > 0) && backend !== null;
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [starting, setStarting] = useState(false);

  // Coming back with the browser's Back button restores the page as it was left.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setStarting(false);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const send = () => {
    if (!canSend) return;
    const device = checkDeviceSupport();
    if (!device.supported) {
      toast({ title: 'Device not supported', description: device.reason ?? 'Use a desktop browser to build with Botflow.' });
      return;
    }
    setName(prompt.trim().replace(/\s+/g, ' ').slice(0, NAME_MAX) || 'New project');
    setNaming(true);
  };

  const connectConvex = async () => {
    try {
      const res = await fetch(`/api/oauth/convex/start?return_to=${encodeURIComponent('/hackathon')}`);
      const data = (await res.json().catch(() => ({}))) as { authUrl?: string };
      if (data.authUrl) window.location.href = data.authUrl;
      else throw new Error('no authUrl');
    } catch {
      toast({ title: 'Couldn’t start connecting Convex', description: 'Try again in a moment.' });
    }
  };

  const create = async () => {
    if (!backend || starting) return;
    if (backend === 'user' && !ownOptions.hasConvex) {
      setNaming(false);
      await connectConvex();
      return;
    }
    setStarting(true);
    const params = new URLSearchParams();
    if (prompt.trim()) params.set('prompt', prompt.trim());
    params.set('name', name.trim().slice(0, NAME_MAX) || 'New project');
    params.set('platform', platform);
    params.set('visibility', 'public');
    params.set('hackathon', event.id);
    params.set('backendType', backend);
    if (pickedModel) params.set('hackathonModel', pickedModel.id);
    if (images.length > 0) {
      try {
        const parts = await Promise.all(
          images.map(
            (img) =>
              new Promise<{ type: 'file'; mediaType: string; url: string; filename: string }>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () =>
                  resolve({ type: 'file', mediaType: img.file.type || 'image/jpeg', url: reader.result as string, filename: img.file.name });
                reader.onerror = reject;
                reader.readAsDataURL(img.file);
              }),
          ),
        );
        sessionStorage.setItem(PENDING_IMAGES_KEY, JSON.stringify(parts));
      } catch (err) {
        console.error('Failed to keep the images for the editor:', err);
      }
    }
    try {
      sessionStorage.removeItem(DRAFT_KEY);
    } catch {}
    // /start creates the project and opens the editor.
    window.location.assign(`/start?${params.toString()}`);
  };

  /* ---------------------------------- view ---------------------------------- */

  const placeholder = disabledReason ?? blockedReason ?? `What will you build for ${event.name}?`;

  return (
    <div className="w-full text-left">
      {platforms.length > 0 && (
        <div
          role="radiogroup"
          aria-label="Platform"
          className="relative z-10 flex items-end gap-1 pl-4 sm:pl-6"
          style={{ marginBottom: -frameWidth }}
          onKeyDown={(e) => {
            if (platforms.length < 2 || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
            e.preventDefault();
            const next = platforms[(platforms.indexOf(platform) + (e.key === 'ArrowRight' ? 1 : platforms.length - 1)) % platforms.length];
            setPlatform(next);
            e.currentTarget.querySelector<HTMLButtonElement>(`[data-platform="${next}"]`)?.focus();
          }}
        >
          {platforms.map((p) => {
            const selected = p === platform;
            const swift = p === 'swift';
            return (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                data-platform={p}
                onClick={() => setPlatform(p)}
                title={swift ? 'Build a native Swift app' : 'Build a web app'}
                className={cn(
                  'relative inline-flex items-center gap-1.5 rounded-t-xl px-3 py-1.5 text-xs font-medium transition sm:px-4 sm:text-sm pointer-coarse:px-3.5 pointer-coarse:py-2.5 pointer-coarse:text-sm',
                  selected ? 'bg-[var(--sand-elevated)] text-[var(--sand-text)]' : 'bg-[var(--sand-surface)] text-[var(--sand-text-muted)] hover:text-[var(--sand-text)]',
                )}
                style={
                  selected
                    ? {
                        borderColor: frameColor,
                        borderTopWidth: frameWidth,
                        borderLeftWidth: frameWidth,
                        borderRightWidth: frameWidth,
                        borderBottomWidth: 0,
                        ...(swift ? { color: SWIFT_ORANGE } : {}),
                      }
                    : { borderColor: frameColor, borderBottomWidth: frameWidth }
                }
              >
                {swift ? (
                  <Swift className="h-3.5 w-3.5 sm:h-4 sm:w-4" style={{ color: SWIFT_ORANGE }} />
                ) : (
                  <Globe className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                )}
                {swift ? 'Swift' : 'Web'}
              </button>
            );
          })}
        </div>
      )}

      <div
        className={cn(
          'flex flex-col rounded-2xl border bg-[var(--sand-elevated)] shadow-[0_2px_0_rgba(0,0,0,0.02),0_20px_60px_-20px_rgba(0,0,0,0.18)] transition-opacity sm:rounded-3xl',
          disabled && 'opacity-80',
        )}
        style={{ borderColor: frameColor, borderWidth: frameWidth }}
      >
        <label htmlFor={promptId} className="sr-only">
          What do you want to build?
        </label>
        <textarea
          id={promptId}
          ref={textareaRef}
          placeholder={placeholder}
          className="modern-scrollbar w-full resize-none overflow-y-auto bg-transparent px-4 pb-2 pt-3 text-left text-sm text-[var(--sand-text)] placeholder-[var(--sand-text-muted)] outline-none disabled:cursor-not-allowed sm:px-5 sm:pt-4 sm:text-lg"
          style={{ minHeight: 96, maxHeight: 200 }}
          maxLength={PROMPT_MAX}
          value={prompt}
          disabled={disabled || starting}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          onPaste={(e) => {
            if (!imagesAllowed) return;
            const files = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'));
            if (files.length > 0) {
              e.preventDefault();
              void addImages(files);
            }
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,.jpg,.jpeg,image/png,.png,image/webp,.webp"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (files.length > 0) void addImages(files);
          }}
        />
        <div className="flex flex-col gap-1 px-2.5 pb-2.5 pt-1 sm:px-3 sm:pb-3">
          {images.length > 0 && (
            <div className="modern-scrollbar flex gap-2 overflow-x-auto pb-1">
              {images.map((img) => (
                <div key={img.id} className="group relative shrink-0">
                  <div className="h-10 w-10 overflow-hidden rounded-lg border border-[var(--sand-border)]">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={img.localUrl} alt={img.file.name} className="h-full w-full object-cover" />
                  </div>
                  <button
                    type="button"
                    onClick={() => removeImage(img.id)}
                    className="tap-44 absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border border-[var(--sand-border)] bg-[var(--sand-elevated)] text-[var(--sand-text-muted)] opacity-0 transition-opacity hover:text-[var(--sand-text)] group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:size-5 pointer-coarse:opacity-100"
                    aria-label={`Remove ${img.file.name}`}
                  >
                    <IconX size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-center justify-between gap-1.5 sm:gap-2">
            <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={disabled || !imagesAllowed}
                className={cn(chipClass, 'w-8 shrink-0 px-0 disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:w-10 pointer-coarse:px-0')}
                aria-label="Attach image"
                title={imagesAllowed ? 'Attach image' : 'This model can’t read images'}
              >
                <Plus className="h-4 w-4 text-[var(--sand-text)]" />
              </button>
              <ModelChip
                models={models}
                model={model}
                picked={picked}
                defaultModelId={fallbackModel?.id ?? null}
                disabled={disabled}
                onPick={setPicked}
              />
              <BackendChip
                choices={backendChoices}
                value={backend}
                loading={own && event.backend !== 'off' && !ownOptions.loaded}
                hasConvex={ownOptions.hasConvex}
                disabled={disabled}
                hackathonName={event.name}
                onPick={setBackendChoice}
              />
            </div>
            <button
              type="button"
              onClick={send}
              disabled={!canSend || starting}
              aria-label="Start building"
              className={cn(
                'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--sand-text)] bg-linear-to-b from-white/[0.09] to-white/0 text-[var(--sand-bg)] shadow-md inset-shadow-bevel-ink transition pointer-coarse:h-11 pointer-coarse:w-11',
                !canSend || starting ? 'cursor-not-allowed opacity-40' : 'hover:opacity-80',
              )}
            >
              <ArrowUp className="h-5 w-5" />
            </button>
          </div>
        </div>
      </div>

      <p className="mt-3 px-1 text-center text-[13px] leading-relaxed text-[var(--sand-text-muted)]">
        {disabled
          ? null
          : `Projects you start here count for ${event.name}.${
              backend === 'hackathon' ? ' Each gets a database from the hackathon, with nothing to connect.' : ''
            }${noDatabase && event.backend === 'optional' ? ' The hackathon’s database isn’t connected yet, so projects start without one.' : ''}`}
      </p>

      <Dialog
        open={naming}
        onClose={() => !starting && setNaming(false)}
        title="Name your project"
        description="The judges and the big screen show this name. You can rename it later."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setNaming(false)} disabled={starting}>
              Cancel
            </Button>
            <Button onClick={() => void create()} disabled={starting || !name.trim()}>
              {starting ? 'Starting…' : backend === 'user' && !ownOptions.hasConvex ? 'Connect Convex' : 'Start building'}
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <Field label="Project name" htmlFor={`${promptId}-name`}>
            <TextInput
              id={`${promptId}-name`}
              autoFocus
              value={name}
              maxLength={NAME_MAX}
              onChange={(e) => setName(e.target.value)}
              enterKeyHint="go"
              disabled={starting}
            />
          </Field>
          {backend === 'user' && !ownOptions.hasConvex && (
            <p className="mt-3 text-[13px] leading-relaxed text-muted">
              You chose your own Convex account. Connect it first; your prompt is kept for when you come back.
            </p>
          )}
        </form>
      </Dialog>
    </div>
  );
}

/* --------------------------------- options -------------------------------- */

/** What the contestant's own plan and connections allow, when the hackathon leaves backends to them. */
function useOwnBackendOptions(enabled: boolean): OwnOptions {
  const [options, setOptions] = useState<OwnOptions>({ loaded: false, managed: false, hasConvex: false });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      try {
        const [settingsRes, budgetRes] = await Promise.all([fetch('/api/user-settings'), fetch('/api/usage/budget')]);
        const settings = settingsRes.ok ? ((await settingsRes.json()) as { hasConvexOAuth?: boolean }) : {};
        const budget = budgetRes.ok ? ((await budgetRes.json()) as { tier?: string }) : {};
        const paid = budget.tier === 'pro' || budget.tier === 'max';
        const managed = isManagedConvexEnabled() && (paid || process.env.NEXT_PUBLIC_ALLOW_CLOUD_CONVEX_FOR_ALL === 'true');
        if (!cancelled) setOptions({ loaded: true, managed, hasConvex: Boolean(settings.hasConvexOAuth) });
      } catch {
        if (!cancelled) setOptions({ loaded: true, managed: false, hasConvex: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return options;
}

/* ---------------------------------- chips --------------------------------- */

/** A chip that opens a menu of choices above it: click outside or Escape closes, arrows move. */
function ChipMenu({
  label,
  button,
  disabled,
  width = 'w-72',
  children,
}: {
  label: string;
  button: ReactNode;
  disabled?: boolean;
  width?: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    // Focus the chosen item (or the first) when the menu opens.
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])');
    const checked = menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not([disabled])');
    (checked ?? items?.[0])?.focus();
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])') ?? []);
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
    items[next]?.focus();
  };

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        className={cn(chipClass, 'min-w-0 max-w-full gap-1.5 px-2.5 disabled:cursor-not-allowed disabled:opacity-60 sm:gap-2 sm:px-3 pointer-coarse:px-3')}
      >
        {button}
        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-50" />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
          className={cn(popoverClass, 'absolute bottom-full left-0 z-30 mb-2 max-w-[calc(100vw-2.5rem)] overflow-hidden p-1', width)}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}

function MenuChoice({
  checked,
  disabled,
  onSelect,
  icon,
  title,
  detail,
  badge,
}: {
  checked: boolean;
  disabled?: boolean;
  onSelect: () => void;
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none',
        'hover:bg-elevated focus-visible:bg-elevated dark:hover:bg-soft dark:focus-visible:bg-soft',
        'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent pointer-coarse:min-h-11',
        checked && 'bg-elevated dark:bg-soft',
      )}
    >
      <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5 font-medium text-fg">
          <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
          {badge}
        </span>
        {detail && <span className="mt-0.5 block text-xs leading-relaxed text-muted [overflow-wrap:anywhere]">{detail}</span>}
      </span>
      {checked && <Check aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-fg" />}
    </button>
  );
}

function ModelChip({
  models,
  model,
  picked,
  defaultModelId,
  disabled,
  onPick,
}: {
  models: HackathonModelPublic[];
  model: HackathonModelPublic | null;
  picked: string | null;
  defaultModelId: string | null;
  disabled: boolean;
  onPick: (id: string | null) => void;
}) {
  if (!model) {
    return (
      <span className={cn(chipClass, 'cursor-default gap-1.5 px-2.5 text-muted sm:px-3')} title="The organizer hasn’t switched on any models yet">
        <Slash aria-hidden="true" className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">No models yet</span>
        <span className="sr-only sm:hidden">No models yet</span>
      </span>
    );
  }
  return (
    <ChipMenu
      label={`Model: ${model.label}`}
      disabled={disabled}
      width="w-80"
      button={
        <>
          <HackathonGlyph glyph={model.glyph} size={15} />
          <span className="min-w-0 truncate max-sm:max-w-[7.5rem]">{model.label}</span>
        </>
      }
    >
      {(close) => (
        <>
          <p className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-subtle">Hackathon models</p>
          {models.map((m) => (
            <MenuChoice
              key={m.id}
              checked={model.id === m.id}
              disabled={m.exhausted}
              onSelect={() => {
                // The default stays "the default", so the organizer's changes to it carry through.
                onPick(m.id === defaultModelId && picked === null ? null : m.id);
                close();
              }}
              icon={<HackathonGlyph glyph={m.glyph} size={16} />}
              title={m.label}
              detail={m.exhausted ? 'Its budget is used up.' : m.description}
              badge={
                m.id === defaultModelId ? (
                  <span className="rounded-full border border-border px-1.5 py-px text-[10px] font-medium text-muted">Default</span>
                ) : null
              }
            />
          ))}
        </>
      )}
    </ChipMenu>
  );
}

const BACKEND_TEXT: Record<BackendChoice, { title: string; short: string; detail: string }> = {
  hackathon: { title: 'Hackathon database', short: 'Hackathon DB', detail: 'Convex, provided by the hackathon. Nothing to connect.' },
  platform: { title: 'Botflow managed', short: 'Managed', detail: 'Convex from your plan. We handle the infrastructure.' },
  user: { title: 'Your Convex', short: 'Your Convex', detail: 'On your own Convex account.' },
  none: { title: 'No backend', short: 'No backend', detail: 'Frontend only: no database, no functions.' },
};

function BackendIcon({ choice, className }: { choice: BackendChoice; className?: string }) {
  if (choice === 'none') return <Slash aria-hidden="true" className={cn('h-3.5 w-3.5', className)} />;
  if (choice === 'user') {
    // White mark: flipped to ink in light mode so it isn't washed out.
    // eslint-disable-next-line @next/next/no-img-element
    return <img src="/convex-white.svg" className={cn('h-3.5 w-3.5 invert dark:invert-0', className)} alt="" />;
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/convex-color.svg" className={cn('h-3.5 w-3.5', className)} alt="" />;
}

function BackendChip({
  choices,
  value,
  loading,
  hasConvex,
  disabled,
  hackathonName,
  onPick,
}: {
  choices: BackendChoice[];
  value: BackendChoice | null;
  loading: boolean;
  hasConvex: boolean;
  disabled: boolean;
  hackathonName: string;
  onPick: (choice: BackendChoice) => void;
}) {
  if (loading || !value) {
    return <span className="block h-8 w-11 shrink-0 animate-pulse rounded-full bg-soft sm:w-32 pointer-coarse:h-10 pointer-coarse:w-14" role="status" aria-label="Loading backend options" />;
  }
  const text = BACKEND_TEXT[value];
  // One choice: the hackathon decided. Shown, with why, but not a menu.
  if (choices.length < 2) {
    const why =
      value === 'none'
        ? `${hackathonName} projects are frontend only.`
        : value === 'hackathon'
          ? `Every ${hackathonName} project gets a database from the hackathon.`
          : `Every ${hackathonName} project needs a backend.`;
    return (
      <span className={cn(chipClass, 'min-w-0 cursor-default gap-1.5 px-2.5 sm:gap-2 sm:px-3')} title={why}>
        <BackendIcon choice={value} />
        <span className="hidden truncate sm:inline">{text.title}</span>
        <span className="sr-only sm:hidden">{text.title}</span>
        <Lock aria-hidden="true" className="h-3 w-3 shrink-0 opacity-50" />
        <span className="sr-only">. {why}</span>
      </span>
    );
  }
  return (
    <ChipMenu
      label={`Backend: ${text.title}`}
      disabled={disabled}
      button={
        <>
          <BackendIcon choice={value} />
          <span className="hidden truncate sm:inline">{text.short}</span>
        </>
      }
    >
      {(close) =>
        choices.map((choice) => (
          <MenuChoice
            key={choice}
            checked={value === choice}
            onSelect={() => {
              onPick(choice);
              close();
            }}
            icon={<BackendIcon choice={choice} className="h-4 w-4" />}
            title={BACKEND_TEXT[choice].title}
            detail={choice === 'user' && !hasConvex ? 'Connect your Convex account when you start.' : BACKEND_TEXT[choice].detail}
          />
        ))
      }
    </ChipMenu>
  );
}

