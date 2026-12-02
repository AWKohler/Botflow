'use client';

/** Before the clock starts: how to get in, and who already has. */
import { ArrowRight } from 'lucide-react';
import type { AdminHackathon, AdminParticipant } from '@/lib/hackathon/admin-types';
import { formatJoinCode } from '@/lib/hackathon/shared';
import { fitSize } from '../model';
import { Announcement, Count, NameChips, u } from '../parts';

const STEPS = ['Sign in to Botflow', 'Open the Hackathon tab', 'Enter the code'];

export function LobbyScene({
  hackathon,
  contestants,
  host,
  animate,
}: {
  hackathon: AdminHackathon;
  contestants: AdminParticipant[];
  /** This site's address, as people should type it. */
  host: string;
  animate: boolean;
}) {
  // In draft the code doesn't work yet; showing it would only collect failed tries.
  const joinable = hackathon.status === 'open' && hackathon.joinsOpen;
  const code = formatJoinCode(hackathon.joinCode);
  const people = contestants.map((p) => ({ id: p.id, name: p.name })).reverse();
  const count = contestants.length;

  return (
    <div className="stg-lobby flex h-full flex-col items-center" data-announce={hackathon.announcement ? true : undefined}>
      <Announcement announcement={hackathon.announcement} animate={animate} />

      <header className="flex max-w-full flex-col items-center text-center">
        <h1 className="stg-title stg-clamp-2" style={{ fontSize: fitSize(hackathon.name, 6.2, 84, 3.2) }}>
          {hackathon.name}
        </h1>
        {hackathon.tagline ? (
          <p className="stg-dim stg-clamp-2" style={{ fontSize: u(2.1, 15), marginTop: u(0.8, 6), maxWidth: u(78, 300) }}>
            {hackathon.tagline}
          </p>
        ) : null}
      </header>

      <section className="flex flex-col items-center" style={{ marginTop: u(2.2, 14) }} aria-label="How to join">
        <p className="stg-label">{joinable ? 'Join code' : hackathon.status === 'draft' ? 'The lobby opens soon' : 'Joining is closed'}</p>
        <div className="stg-code" data-open={joinable || undefined} aria-label={joinable ? `Join code ${code}` : undefined}>
          {[...code].map((char, i) =>
            char === '-' ? (
              <span key={i} className="stg-code-dash" aria-hidden="true" />
            ) : (
              <span key={i} className="stg-code-tile" aria-hidden="true">
                {joinable ? char : '•'}
              </span>
            ),
          )}
        </div>

        {joinable ? (
          <>
            <p className="stg-dim text-center" style={{ fontSize: u(2.3, 16), marginTop: u(1.9, 12) }}>
              Go to <span className="stg-address">{host ? `${host}/hackathon` : '/hackathon'}</span>
            </p>
            <ol className="stg-steps" style={{ marginTop: u(1.5, 10) }}>
              {STEPS.map((step, i) => (
                <li key={step} className="stg-step">
                  <span className="stg-step-n">{i + 1}</span>
                  <span>{step}</span>
                  {i < STEPS.length - 1 ? <ArrowRight className="stg-step-arrow" aria-hidden="true" /> : null}
                </li>
              ))}
            </ol>
          </>
        ) : (
          <p className="stg-dim text-center" style={{ fontSize: u(2.1, 15), marginTop: u(2.4, 14) }}>
            {hackathon.status === 'draft' ? 'The join code appears here when the lobby opens.' : 'Everyone who is in is in. We start shortly.'}
          </p>
        )}
      </section>

      {/* Nobody can be in before the lobby opens: no empty roll call in draft. */}
      <section
        className="flex min-h-0 w-full flex-1 flex-col items-center justify-end"
        style={{ marginTop: u(1.8, 12), visibility: count === 0 && !joinable ? 'hidden' : undefined }}
        aria-label="Contestants"
      >
        <div className="stg-rule-label">
          <span className="stg-rule" />
          <span className="stg-rule-text">
            {count === 0 ? (
              'Be the first one in'
            ) : (
              <>
                <strong className="stg-ink">
                  <Count value={count} animate={animate} />
                </strong>{' '}
                {count === 1 ? 'contestant is in' : 'contestants are in'}
              </>
            )}
          </span>
          <span className="stg-rule" />
        </div>
        <NameChips people={people} max={12} animate={animate} className="stg-lobby-chips" />
      </section>
    </div>
  );
}
