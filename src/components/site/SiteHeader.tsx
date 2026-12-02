'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Menu, X } from 'lucide-react';
import { SignedIn, SignedOut, UserButton, useUser } from '@/components/auth';
import { buttonClass } from '@/components/ui/button';
import { NARROW_QUERY, useMediaQuery } from '@/components/ui/use-media-query';
import { LiveDot, useHackathonTab } from '@/components/hackathon/participant/shared';
import { useHackathon } from '@/components/hackathon/use-hackathon';
import { cn } from '@/lib/utils';

const EXPLORE_ENABLED = process.env.NEXT_PUBLIC_HIDE_EXPLORE !== 'true';

type NavLink = { href: string; label: string; live?: boolean };

// Signed-out visitors see the product story; signed-in users see their
// workspace destinations. Both end with Pricing and Docs so the header keeps
// the same shape either way.
const VISITOR_LINKS: NavLink[] = [
  ...(EXPLORE_ENABLED ? [{ href: '/explore', label: 'Explore' }] : []),
  { href: '/convex', label: 'Convex' },
  { href: '/blog', label: 'Blog' },
  { href: '/pricing', label: 'Pricing' },
  { href: '/docs', label: 'Docs' },
];

const MEMBER_LINKS: NavLink[] = [
  { href: '/projects', label: 'Projects' },
  ...(EXPLORE_ENABLED ? [{ href: '/explore', label: 'Explore' }] : []),
  { href: '/domains', label: 'Domains' },
  { href: '/pricing', label: 'Pricing' },
  { href: '/docs', label: 'Docs' },
];

// 6×6 diagonal stripe tile (public/stripe.svg) used as a mask so the hatch
// takes the themed --margin-stripe color. Matches MarginHatch in the landing
// components; kept local so the header has no dependency on them.
const HATCH_STYLE = {
  backgroundColor: 'var(--margin-stripe)',
  maskImage: 'url(/stripe.svg)',
  maskRepeat: 'repeat',
  maskPosition: 'left top',
  maskSize: '6px auto',
  WebkitMaskImage: 'url(/stripe.svg)',
  WebkitMaskRepeat: 'repeat',
  WebkitMaskPosition: 'left top',
  WebkitMaskSize: '6px auto',
};

export function BrandMark({ className }: { className?: string }) {
  return (
    <>
      {/* Botflow.io lockup — black on light, white on dark. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/brand/botflow_logo_black.png" alt="Botflow" className={cn('block h-6 w-auto dark:hidden', className)} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/brand/botflow_logo_white.png" alt="Botflow" className={cn('hidden h-6 w-auto dark:block', className)} />
    </>
  );
}

/**
 * The one header for every page outside the workspace: marketing, legal and
 * the signed-in app pages all share this bar so navigation never changes
 * shape from page to page.
 */
export function SiteHeader() {
  const pathname = usePathname() ?? '/';
  const { isSignedIn, isLoaded } = useUser();
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);

  useEffect(() => setMenuOpen(false), [pathname]);
  // The menu belongs to the phone layout. Leaving it (a rotated phone, a
  // widened window) closes the menu, which also releases the scroll lock.
  const narrow = useMediaQuery(NARROW_QUERY);
  useEffect(() => {
    if (!narrow) setMenuOpen(false);
  }, [narrow]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    // The page behind does not scroll while the menu is open, and cannot be
    // tabbed into or read: everything beside the header is inert.
    const { overflow } = document.documentElement.style;
    document.documentElement.style.overflow = 'hidden';
    const inerted: Element[] = [];
    for (let el: Element | null = headerRef.current; el && el !== document.body; el = el.parentElement) {
      for (const sibling of Array.from(el.parentElement?.children ?? [])) {
        if (sibling === el || sibling.hasAttribute('inert') || sibling.tagName === 'SCRIPT' || sibling.tagName === 'STYLE') continue;
        sibling.setAttribute('inert', '');
        inerted.push(sibling);
      }
    }
    return () => {
      document.removeEventListener('keydown', onKey);
      document.documentElement.style.overflow = overflow;
      for (const el of inerted) el.removeAttribute('inert');
    };
  }, [menuOpen]);

  // While a hackathon is running (or the user is in one) members get its tab,
  // right after Projects. Signed-out visitors get no answer, so no tab.
  const hackathonTab = useHackathonTab(useHackathon());
  const memberLinks = useMemo<NavLink[]>(() => {
    if (!hackathonTab.show) return MEMBER_LINKS;
    const [projects, ...rest] = MEMBER_LINKS;
    return [projects, { href: '/hackathon', label: 'Hackathon', live: hackathonTab.live }, ...rest];
  }, [hackathonTab.show, hackathonTab.live]);
  const links = isSignedIn ? memberLinks : VISITOR_LINKS;
  const isActive = (href: string) => pathname === href || pathname.startsWith(`${href}/`);

  return (
    <>
      <header ref={headerRef} className="sticky top-0 z-50 border-b border-border bg-bg/85 backdrop-blur-lg">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 select-none overflow-hidden">
          <div className="absolute inset-y-0 left-0 w-4 sm:w-6" style={HATCH_STYLE} />
          <div className="absolute inset-y-0 right-0 w-4 sm:w-6" style={HATCH_STYLE} />
        </div>

        <div className="relative mx-auto flex h-14 max-w-7xl items-center justify-between gap-4 px-6 sm:px-10 md:grid md:grid-cols-[1fr_auto_1fr]">
          <Link href="/" className="flex items-center rounded-md" aria-label="Botflow home">
            <BrandMark />
          </Link>

          <nav
            aria-label="Main"
            className={cn(
              'hidden items-center gap-1 text-sm md:flex',
              // Hold the nav invisible until we know which link set applies, so
              // it never flashes the visitor links at a signed-in user.
              !isLoaded && 'invisible',
            )}
          >
            {links.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                aria-current={isActive(link.href) ? 'page' : undefined}
                className={cn(
                  'rounded-md px-3 py-1.5 font-medium transition-colors',
                  isActive(link.href) ? 'text-fg' : 'text-muted hover:text-fg',
                )}
              >
                {link.label}
                {link.live && <LiveDot />}
              </Link>
            ))}
          </nav>

          <div className="flex items-center justify-end gap-2">
            <SignedOut>
              <Link href="/sign-in" className={buttonClass({ variant: 'ghost', size: 'sm', className: 'hidden text-fg sm:inline-flex' })}>
                Log in
              </Link>
              {/* The open phone menu carries its own Get started; one is enough. */}
              <Link href="/sign-up" className={buttonClass({ variant: 'primary', size: 'sm', className: menuOpen ? 'max-md:hidden' : undefined })}>
                Get started
              </Link>
            </SignedOut>
            <SignedIn>
              <UserButton />
            </SignedIn>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              className={buttonClass({ variant: 'ghost', size: 'icon-sm', className: 'md:hidden' })}
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={menuOpen}
              aria-controls="site-mobile-nav"
            >
              {menuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {menuOpen && (
          <>
            {/* The menu drops over the page instead of pushing it down; a tap
                on the dimmed page behind closes it. (Positioned from the header:
                its backdrop blur makes it the containing block.) */}
            <div
              aria-hidden="true"
              className="absolute inset-x-0 top-full h-dvh touch-none bg-black/25 md:hidden"
              onClick={() => setMenuOpen(false)}
            />
            <nav
              id="site-mobile-nav"
              aria-label="Mobile"
              // No taller than the screen under the header: on a short window
              // (landscape, large text) the menu scrolls instead of losing its last rows.
              className="absolute inset-x-0 top-full max-h-[calc(100dvh-3.5rem)] overflow-y-auto overscroll-contain border-y border-border bg-bg px-6 pb-5 pt-1 shadow-lg md:hidden"
            >
              <ul className="divide-y divide-border">
                {links.map((link) => (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      aria-current={isActive(link.href) ? 'page' : undefined}
                      className={cn(
                        'flex h-[52px] items-center justify-between text-base font-medium',
                        isActive(link.href) ? 'text-fg' : 'text-muted',
                      )}
                    >
                      <span>
                        {link.label}
                        {link.live && <LiveDot />}
                      </span>
                      <ChevronRight aria-hidden="true" className="h-4 w-4 text-subtle" />
                    </Link>
                  </li>
                ))}
              </ul>
              <SignedOut>
                <div className="mt-4 grid grid-cols-2 gap-2.5">
                  <Link href="/sign-in" className={buttonClass({ variant: 'secondary', size: 'lg' })}>
                    Log in
                  </Link>
                  <Link href="/sign-up" className={buttonClass({ variant: 'primary', size: 'lg' })}>
                    Get started
                  </Link>
                </div>
              </SignedOut>
            </nav>
          </>
        )}
      </header>

    </>
  );
}
