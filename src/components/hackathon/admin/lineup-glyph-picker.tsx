'use client';

/**
 * Pick the mark contestants see next to a model: an emoji or a few
 * characters, one of the built-in icons, or a small uploaded image.
 */
import { useRef, useState } from 'react';
import { ImageUp, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TextInput } from '@/components/ui/field';
import { HackathonGlyph } from '@/components/hackathon/glyph';
import { GLYPH_ICONS, isImageGlyph } from '@/lib/hackathon/shared';
import { cn } from '@/lib/utils';

const IMAGE_SIZE = 64;
/** Under the server's limit, with room to spare. */
const MAX_DATA_URL = 90_000;

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('unreadable'));
    };
    img.src = url;
  });
}

/** The image, centre-cropped to a square and scaled to 64×64, as a PNG data URL. */
async function toGlyphDataUrl(file: File): Promise<string> {
  const img = await loadImage(file);
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  if (!side) throw new Error('unreadable');
  const canvas = document.createElement('canvas');
  canvas.width = IMAGE_SIZE;
  canvas.height = IMAGE_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('unreadable');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, IMAGE_SIZE, IMAGE_SIZE);
  return canvas.toDataURL('image/png');
}

export function GlyphPicker({
  value,
  onChange,
  error,
}: {
  /** "" = no glyph (contestants see the default mark). */
  value: string;
  onChange: (next: string) => void;
  error?: string;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const isIcon = value.startsWith('icon:');
  const isImage = isImageGlyph(value);
  const text = isIcon || isImage ? '' : value;

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    setUploadError(null);
    if (!file.type.startsWith('image/')) {
      setUploadError('Choose an image file.');
      return;
    }
    try {
      const dataUrl = await toGlyphDataUrl(file);
      if (dataUrl.length > MAX_DATA_URL) {
        setUploadError('That image is too detailed to store at this size. Try a simpler one.');
        return;
      }
      onChange(dataUrl);
    } catch {
      setUploadError('That image couldn’t be read. Try a PNG or JPEG.');
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-border bg-bg inset-shadow-well">
          <HackathonGlyph glyph={value || null} size={28} />
        </div>
        <TextInput
          value={text}
          onChange={(e) => {
            setUploadError(null);
            // Four characters as people count them (an emoji is one).
            onChange([...e.target.value.trim()].slice(0, 4).join(''));
          }}
          placeholder="Emoji or up to 4 characters"
          aria-label="Emoji or up to four characters"
          aria-invalid={error ? true : undefined}
          className="w-56 max-w-full flex-1 sm:flex-none"
        />
        <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
          <ImageUp className="h-3.5 w-3.5" strokeWidth={1.75} />
          Upload image
        </Button>
        {value && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setUploadError(null);
              onChange('');
            }}
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.75} />
            Clear
          </Button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            void pickFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      <div role="radiogroup" aria-label="Built-in icons" className="flex flex-wrap gap-1.5">
        {GLYPH_ICONS.map((name) => {
          const glyph = `icon:${name}`;
          const active = value === glyph;
          return (
            <button
              key={name}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={name}
              title={name}
              onClick={() => {
                setUploadError(null);
                onChange(glyph);
              }}
              className={cn(
                'flex h-9 w-9 items-center justify-center rounded-lg border transition-colors pointer-coarse:h-11 pointer-coarse:w-11',
                active ? 'border-accent bg-accent-soft ring-2 ring-accent/20' : 'border-border bg-bg hover:border-border-strong hover:bg-elevated',
              )}
            >
              <HackathonGlyph glyph={glyph} size={18} />
            </button>
          );
        })}
      </div>
      {(uploadError || error) && (
        <p role="alert" className="text-xs text-danger">
          {uploadError ?? error}
        </p>
      )}
    </div>
  );
}
