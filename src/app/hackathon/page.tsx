import { HackathonHome } from '@/components/hackathon/participant/hackathon-home';

export const metadata = { title: 'Hackathon' };

/** Contestants' page: enter with a code, then the clock, the brief, projects and the submission. */
export default function HackathonPage() {
  return <HackathonHome />;
}
