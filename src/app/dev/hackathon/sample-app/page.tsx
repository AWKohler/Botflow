import { notFound } from 'next/navigation';

export const dynamic = 'force-dynamic';

const NAMES = ['Budget Buddy', 'Recipe Roulette', 'Standup Bingo', 'Plant Parent', 'Trail Mix', 'Pocket Tutor', 'Gig Ledger', 'Moodboard Mixer', 'Queue Skipper', 'Neighbourly', 'Shift Swap', 'Bedtime Atlas', 'Chore Wars', 'Tiny Habits'];
const HUES = [221, 12, 152, 280, 38, 190, 330, 96, 260, 20, 170, 300, 60, 205];

/**
 * Dev-only stand-in for a contestant's running app, loaded in the harness's
 * preview iframes. Inline styles: it is its own little world, like a real
 * project's dev server. 404s outside development.
 */
export default async function SampleAppPage({ searchParams }: { searchParams: Promise<{ seed?: string }> }) {
  if (process.env.NODE_ENV !== 'development') notFound();
  const seed = Math.abs(Number((await searchParams).seed) || 0) % NAMES.length;
  const hue = HUES[seed];
  const rows = ['Groceries', 'Rent', 'Coffee', 'Bike repair', 'Books', 'Streaming'];
  return (
    <div style={{ minHeight: '100vh', fontFamily: 'ui-sans-serif, system-ui, sans-serif', background: `hsl(${hue} 60% 97%)`, color: `hsl(${hue} 40% 14%)` }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '20px 32px', background: `hsl(${hue} 72% 46%)`, color: 'white' }}>
        <strong style={{ fontSize: 22, letterSpacing: -0.3 }}>{NAMES[seed]}</strong>
        <span style={{ fontSize: 14, opacity: 0.85 }}>Today · 3 new</span>
      </header>
      <main style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 20, padding: 32 }}>
        {rows.map((row, i) => (
          <div key={row} style={{ borderRadius: 16, padding: 20, background: 'white', boxShadow: `0 1px 0 hsl(${hue} 30% 88%), 0 8px 24px hsl(${hue} 40% 50% / 0.08)` }}>
            <div style={{ fontSize: 13, opacity: 0.6 }}>{row}</div>
            <div style={{ fontSize: 30, fontWeight: 700, marginTop: 6 }}>${(((seed + 3) * (i + 2) * 37) % 480) + 12}</div>
            <div style={{ marginTop: 14, height: 8, borderRadius: 99, background: `hsl(${hue} 50% 92%)` }}>
              <div style={{ width: `${30 + ((seed * 13 + i * 17) % 65)}%`, height: '100%', borderRadius: 99, background: `hsl(${(hue + i * 24) % 360} 70% 52%)` }} />
            </div>
          </div>
        ))}
      </main>
    </div>
  );
}
