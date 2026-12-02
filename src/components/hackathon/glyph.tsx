/* eslint-disable @next/next/no-img-element */
import {
  Bolt,
  Brain,
  Cpu,
  Flame,
  Gift,
  Rocket,
  Sparkles,
  Star,
  SquareTerminal,
  Trophy,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { isImageGlyph } from '@/lib/hackathon/shared';

const ICONS: Record<string, LucideIcon> = {
  bolt: Bolt,
  sparkles: Sparkles,
  rocket: Rocket,
  flame: Flame,
  trophy: Trophy,
  gift: Gift,
  cpu: Cpu,
  brain: Brain,
  star: Star,
  zap: Zap,
  opencode: SquareTerminal,
  google: Sparkles,
  xai: Zap,
  fireworks: Flame,
};

/** Provider marks that ship as images (public/model-icons). */
const IMAGE_ICONS: Record<string, string> = {
  openai: '/model-icons/openai.png',
  anthropic: '/model-icons/anthropic.png',
};

/**
 * The mark the admin gave a hackathon model: an emoji or a few characters, a
 * built-in icon (`icon:<name>`), or an image. `size` is the box in pixels.
 */
export function HackathonGlyph({
  glyph,
  size = 16,
  className,
}: {
  glyph: string | null | undefined;
  size?: number;
  className?: string;
}) {
  const box = { width: size, height: size };
  if (!glyph) {
    return <Sparkles aria-hidden style={box} className={cn('shrink-0 text-accent', className)} strokeWidth={1.75} />;
  }
  if (isImageGlyph(glyph)) {
    return <img src={glyph} alt="" aria-hidden style={box} className={cn('shrink-0 rounded-[4px] object-cover', className)} />;
  }
  if (glyph.startsWith('icon:')) {
    const name = glyph.slice(5);
    if (IMAGE_ICONS[name]) {
      return <img src={IMAGE_ICONS[name]} alt="" aria-hidden style={box} className={cn('shrink-0 rounded-sm object-contain', className)} />;
    }
    const Icon = ICONS[name] ?? Sparkles;
    return <Icon aria-hidden style={box} className={cn('shrink-0 text-accent', className)} strokeWidth={1.75} />;
  }
  return (
    <span
      aria-hidden
      style={{ ...box, fontSize: Math.round(size * ([...glyph].length > 1 ? 0.55 : 0.9)), lineHeight: `${size}px` }}
      className={cn('inline-flex shrink-0 items-center justify-center text-center font-semibold', className)}
    >
      {glyph}
    </span>
  );
}
