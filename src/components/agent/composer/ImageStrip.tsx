'use client';

/** Thumbnails of the images attached to the message being written. */
import { AlertCircle, Loader2, X as IconX } from 'lucide-react';
import type { PendingImage } from '../hooks/useImageAttachments';

export function ImageStrip({ images, onRemove }: { images: PendingImage[]; onRemove: (id: string) => void }) {
  if (images.length === 0) return null;
  return (
    <div className="modern-scrollbar flex gap-2 overflow-x-auto px-4 pb-1">
      {images.map((img) => (
        <div key={img.id} className="group relative shrink-0">
          <div className="flex h-12 w-12 items-center justify-center overflow-hidden rounded-lg border border-border bg-soft">
            {img.uploading ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.localUrl} alt="" className="h-full w-full object-cover opacity-50" />
                <div className="absolute inset-0 flex items-center justify-center">
                  <Loader2 size={16} className="animate-spin text-accent" />
                </div>
              </>
            ) : img.error ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.localUrl} alt="" className="h-full w-full object-cover opacity-30" />
                <div className="absolute inset-0 flex items-center justify-center">
                  <AlertCircle size={16} className="text-danger" />
                </div>
              </>
            ) : (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img src={img.localUrl} alt={img.file.name} className="h-full w-full object-cover" />
            )}
          </div>
          <button
            type="button"
            onClick={() => onRemove(img.id)}
            className="tap-44 absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border border-border bg-surface text-muted opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 pointer-coarse:size-5 pointer-coarse:opacity-100"
            aria-label="Remove image"
          >
            <IconX size={10} />
          </button>
        </div>
      ))}
    </div>
  );
}
