import Link from 'next/link';
import { notFound } from 'next/navigation';

const STATUSES = ['draft', 'open', 'live', 'paused', 'ended', 'judging', 'complete'] as const;
const ADMIN_TABS = ['control', 'board', 'models', 'usage', 'judging', 'settings'] as const;

/**
 * Dev-only index of the hackathon screens with sample data: rehearse the
 * stage, look at the admin dashboard in every state, see what contestants
 * see. Nothing here reads or writes the database. 404s outside development.
 */
export default function HackathonDevIndexPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  const link = 'text-accent underline-offset-2 hover:underline';
  return (
    <main className="mx-auto max-w-3xl space-y-8 px-6 py-12 text-sm text-fg">
      <div>
        <h1 className="text-xl font-semibold">Hackathon screens with sample data</h1>
        <p className="mt-1 text-muted">
          The real components, fed by a made-up event. Controls work on the sample state for as long as the page is open.
        </p>
      </div>
      <section className="space-y-2">
        <h2 className="font-semibold">Stage (the projected display)</h2>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          {STATUSES.filter((s) => s !== 'draft').map((s) => (
            <Link key={s} className={link} href={`/dev/hackathon/stage?status=${s}`}>
              {s}
            </Link>
          ))}
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="font-semibold">Admin dashboard</h2>
        <p>
          <Link className={link} href="/dev/hackathon/list">
            All hackathons
          </Link>
        </p>
        {ADMIN_TABS.map((tab) => (
          <p key={tab} className="flex flex-wrap gap-x-4 gap-y-1">
            <span className="w-16 text-muted">{tab}</span>
            {STATUSES.map((s) => (
              <Link key={s} className={link} href={`/dev/hackathon/admin?status=${s}${tab === 'control' ? '' : `&tab=${tab}`}`}>
                {s}
              </Link>
            ))}
          </p>
        ))}
      </section>
      <section className="space-y-2">
        <h2 className="font-semibold">Contestants</h2>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          <Link className={link} href="/dev/hackathon/join?status=open">
            Enter a code (K7M-2QX)
          </Link>
          <Link className={link} href="/dev/hackathon/picker">
            Model picker
          </Link>
          <Link className={link} href="/dev/hackathon/landing?status=live">
            Landing-page notice
          </Link>
        </p>
        {(['home', 'editor'] as const).map((view) => (
          <p key={view} className="flex flex-wrap gap-x-4 gap-y-1">
            <span className="w-16 text-muted">{view === 'home' ? 'page' : 'editor'}</span>
            {STATUSES.filter((s) => s !== 'draft').map((s) => (
              <Link key={s} className={link} href={`/dev/hackathon/${view}?status=${s}`}>
                {s}
              </Link>
            ))}
          </p>
        ))}
      </section>
    </main>
  );
}
