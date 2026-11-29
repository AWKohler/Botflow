"use client";

/**
 * Which workspace a new project goes into, under the landing page's prompt
 * box. Deliberately quiet (a ghost control), and the caller renders it only
 * when there are at least two workspaces the user can create in.
 */
import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, Layers } from "lucide-react";
import { cn } from "@/lib/utils";
import type { WorkspaceSummary } from "./use-workspaces";

export function WorkspacePicker({
  workspaces,
  value,
  onChange,
  className,
}: {
  workspaces: WorkspaceSummary[];
  value: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const selected = workspaces.find((w) => w.id === value) ?? workspaces[0];

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    // Focus the selected item when the menu opens.
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
    const current = Array.from(items ?? []).find((el) => el.getAttribute("aria-checked") === "true");
    (current ?? items?.[0])?.focus();
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === "ArrowDown") { e.preventDefault(); focusAt(index + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focusAt(index - 1); }
    else if (e.key === "Home") { e.preventDefault(); focusAt(0); }
    else if (e.key === "End") { e.preventDefault(); focusAt(items.length - 1); }
    else if (e.key === "Escape") { e.preventDefault(); close(true); }
    else if (e.key === "Tab") close(false);
  };

  if (!selected) return null;

  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Workspace: ${selected.name}`}
        className="inline-flex max-w-[16rem] items-center gap-1.5 rounded-full px-2.5 py-1 text-[13px] text-[var(--sand-text-muted)] transition hover:bg-[var(--sand-surface)] hover:text-[var(--sand-text)] pointer-coarse:min-h-10 pointer-coarse:px-3 pointer-coarse:text-sm"
      >
        <Layers className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{selected.name}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
      </button>
      {open && (
        <div
          id={menuId}
          ref={menuRef}
          role="menu"
          aria-label="Create in"
          onKeyDown={onMenuKeyDown}
          className="absolute left-0 top-full z-30 mt-1.5 max-h-72 w-64 overflow-y-auto text-left rounded-xl border border-[var(--sand-border)] bg-[var(--sand-surface)] p-1 shadow-lg"
        >
          <div aria-hidden="true" className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium text-[var(--sand-text-muted)]">Create in</div>
          {workspaces.map((w) => (
            <button
              key={w.id}
              type="button"
              role="menuitemradio"
              aria-checked={w.id === selected.id}
              tabIndex={-1}
              onClick={() => {
                onChange(w.id);
                close(true);
              }}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-[var(--sand-text)] outline-none transition focus-visible:bg-[var(--sand-elevated)] pointer-coarse:min-h-11",
                w.id === selected.id ? "bg-[var(--sand-elevated)]" : "hover:bg-[var(--sand-elevated)]",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{w.name}</span>
                {w.role === "editor" && w.ownerName && (
                  <span className="block truncate text-xs text-[var(--sand-text-muted)]">{w.ownerName}&rsquo;s workspace</span>
                )}
              </span>
              {w.id === selected.id && <Check className="h-4 w-4 shrink-0" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
