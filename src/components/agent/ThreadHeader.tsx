'use client';

/**
 * The chat's header: where you are (the project, with a way back) on the
 * left; the chat's three actions on the right. On phones the workspace has
 * its own top bar, and the actions render into it as a single menu instead.
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { ChevronLeft, MoreHorizontal, PanelLeft, Settings2, SquarePen, Trash2 } from 'lucide-react';
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/menu';
import { cn } from '@/lib/utils';
import { ATTENTION_DOT_CLASS, PeopleChips, type ThreadAttention, type ThreadPerson } from './ThreadsSheet';

/** Icon button in the chat header: 44px touch target on phones, 28px on desktop. */
const headerIconButton =
  'relative flex size-11 items-center justify-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg md:size-7';

export function ThreadHeader({
  projectName,
  viewerIds,
  people,
  threadsAttention,
  onOpenThreads,
  onNewChat,
  onOpenSettings,
  onClearChat,
}: {
  projectName: string | null;
  /** Other members viewing this thread right now. */
  viewerIds: string[];
  people: Record<string, ThreadPerson>;
  /** Most urgent status among the OTHER threads, for the dot on the chats button. */
  threadsAttention: ThreadAttention | null;
  onOpenThreads: () => void;
  onNewChat: () => void;
  onOpenSettings: () => void;
  onClearChat: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // Slot in the workspace's phone top bar (absent in workspaces without one).
  const [mobileSlot, setMobileSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setMobileSlot(document.getElementById('workspace-chat-actions'));
  }, []);

  return (
    <>
      <div
        className={cn(
          'items-center justify-between gap-2 border-b border-border px-1 pb-2 pt-0.5',
          // Where the workspace has a phone top bar, the actions live there instead.
          mobileSlot ? 'hidden md:flex' : 'flex',
        )}
      >
        <div className="flex min-w-0 items-center gap-0.5">
          <Link
            href="/projects"
            title="All projects"
            aria-label="Back to all projects"
            className="-ml-1 hidden size-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg md:flex"
          >
            <ChevronLeft size={16} />
          </Link>
          <span className="truncate pl-1.5 text-[13px] font-medium text-fg md:pl-0.5" title={projectName ?? undefined}>
            {projectName ?? ' '}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <PeopleChips userIds={viewerIds} people={people} />
          <button type="button" onClick={onOpenThreads} title="Chats" aria-label="Open chats" className={headerIconButton}>
            <PanelLeft size={16} />
            {threadsAttention && (
              <span
                aria-hidden
                className={cn(
                  'absolute right-2.5 top-2.5 size-2 rounded-full ring-2 ring-surface md:right-0.5 md:top-0.5',
                  ATTENTION_DOT_CLASS[threadsAttention],
                )}
              />
            )}
          </button>
          <button type="button" onClick={onNewChat} title="New chat" aria-label="New chat" className={headerIconButton}>
            <SquarePen size={16} strokeWidth={1.75} />
          </button>
          <div className="relative">
            <button
              type="button"
              title="More"
              aria-label="More chat actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
              className={cn(headerIconButton, '-mr-1')}
            >
              <MoreHorizontal size={16} />
            </button>
            {menuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
                <Menu className="absolute right-0 top-full z-50 mt-1 w-52">
                  <MenuItem onClick={() => { setMenuOpen(false); onOpenSettings(); }}>
                    <Settings2 size={15} strokeWidth={1.75} className="text-muted" />
                    Usage and settings
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem tone="danger" onClick={() => { setMenuOpen(false); onClearChat(); }}>
                    <Trash2 size={15} strokeWidth={1.75} />
                    Clear this chat
                  </MenuItem>
                </Menu>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Phone: the chat's actions, rendered into the workspace top bar. */}
      {mobileSlot &&
        createPortal(
          <div className="relative md:hidden">
            <button
              type="button"
              title="Chat actions"
              aria-label="Chat actions"
              aria-haspopup="menu"
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((v) => !v)}
              className={headerIconButton}
            >
              <MoreHorizontal size={18} />
              {threadsAttention && (
                <span
                  aria-hidden
                  className={cn('absolute right-2.5 top-2.5 size-2 rounded-full ring-2 ring-surface', ATTENTION_DOT_CLASS[threadsAttention])}
                />
              )}
            </button>
            {mobileMenuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setMobileMenuOpen(false)} />
                <Menu className="absolute right-0 top-full z-50 mt-1 w-60">
                  <MenuItem className="min-h-11" onClick={() => { setMobileMenuOpen(false); onNewChat(); }}>
                    <SquarePen size={16} strokeWidth={1.75} className="text-muted" />
                    New chat
                  </MenuItem>
                  <MenuItem className="min-h-11" onClick={() => { setMobileMenuOpen(false); onOpenThreads(); }}>
                    <PanelLeft size={16} className="text-muted" />
                    All chats
                  </MenuItem>
                  <MenuItem className="min-h-11" onClick={() => { setMobileMenuOpen(false); onOpenSettings(); }}>
                    <Settings2 size={16} strokeWidth={1.75} className="text-muted" />
                    Usage and settings
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem tone="danger" className="min-h-11" onClick={() => { setMobileMenuOpen(false); onClearChat(); }}>
                    <Trash2 size={16} strokeWidth={1.75} />
                    Clear this chat
                  </MenuItem>
                </Menu>
              </>
            )}
          </div>,
          mobileSlot,
        )}
    </>
  );
}
