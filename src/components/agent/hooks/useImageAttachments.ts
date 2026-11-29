'use client';

/**
 * Images attached to the message being written: the pending strip, uploads,
 * and (Swift projects) grabbing a frame of the running simulator.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { processImageForUpload } from '@/lib/image-processing';

export interface PendingImage {
  id: string;
  file: File;
  localUrl: string;
  uploading: boolean;
  uploaded: boolean;
  error?: string;
  dbId?: string;
  url?: string;
  key?: string;
}

export type ImageFilePart = { type: 'file'; mediaType: `image/${string}`; url: string; filename: string };

export const MAX_IMAGES = 10;

type Toast = (opts: { title: string; description?: string }) => void;

export function useImageAttachments({
  projectId,
  isSwift,
  toast,
}: {
  projectId: string;
  /** Swift projects can attach a screenshot of the simulator. */
  isSwift: boolean;
  toast: Toast;
}) {
  const [pendingImages, setImagesState] = useState<PendingImage[]>([]);
  // The list also lives in a ref: sending reads it right after awaiting
  // uploads, before React has re-rendered with their results.
  const imagesRef = useRef<PendingImage[]>([]);
  const setPendingImages = useCallback((update: (prev: PendingImage[]) => PendingImage[]) => {
    imagesRef.current = update(imagesRef.current);
    setImagesState(imagesRef.current);
  }, []);
  const pendingUploadsRef = useRef<Map<string, Promise<void>>>(new Map());
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Add one image to the pending strip and start its upload. Shared by the
  // file picker and the simulator screenshot, so both attach identically.
  const enqueueImageFile = useCallback((file: File) => {
    const pendingId = crypto.randomUUID();
    const localUrl = URL.createObjectURL(file);
    setPendingImages((prev) => [...prev, { id: pendingId, file, localUrl, uploading: true, uploaded: false }]);

    const upload = (async () => {
      try {
        const processed = await processImageForUpload(file);
        const formData = new FormData();
        formData.append('file', processed);
        formData.append('projectId', projectId);
        const res = await fetch('/api/chat-images/upload', { method: 'POST', body: formData });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? 'Upload failed');
        }
        const { id: dbId, url, key } = (await res.json()) as { id: string; url: string; key: string };
        setPendingImages((prev) =>
          prev.map((img) => (img.id === pendingId ? { ...img, uploading: false, uploaded: true, dbId, url, key } : img)),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Upload failed';
        setPendingImages((prev) =>
          prev.map((img) => (img.id === pendingId ? { ...img, uploading: false, uploaded: false, error: message } : img)),
        );
      } finally {
        pendingUploadsRef.current.delete(pendingId);
      }
    })();
    pendingUploadsRef.current.set(pendingId, upload);
  }, [projectId, setPendingImages]);

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const all = Array.from(e.target.files ?? []);
    if (all.length === 0) return;
    e.target.value = '';
    const slots = MAX_IMAGES - pendingImages.length;
    if (slots <= 0) {
      toast({ title: `Maximum ${MAX_IMAGES} images per message` });
      return;
    }
    const files = all.slice(0, slots);
    if (files.length < all.length) {
      toast({ title: `Maximum ${MAX_IMAGES} images per message — ${all.length - files.length} file(s) skipped` });
    }
    for (const file of files) enqueueImageFile(file);
  }, [pendingImages.length, toast, enqueueImageFile]);

  const removeImage = useCallback((pendingId: string) => {
    setPendingImages((prev) => {
      const img = prev.find((i) => i.id === pendingId);
      if (img) {
        URL.revokeObjectURL(img.localUrl);
        if (img.dbId) {
          fetch('/api/chat-images/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: img.dbId }),
          }).catch(() => {});
        }
      }
      return prev.filter((i) => i.id !== pendingId);
    });
  }, [setPendingImages]);

  /** Drop every pending image without deleting the uploads (the chat was cleared). */
  const clearImages = useCallback(() => {
    setPendingImages((prev) => {
      prev.forEach((img) => URL.revokeObjectURL(img.localUrl));
      return [];
    });
  }, [setPendingImages]);

  /**
   * Take the attached images for sending: waits for uploads in flight,
   * empties the strip, and returns the uploaded ones as message file parts.
   */
  const takeImages = useCallback(async (): Promise<ImageFilePart[]> => {
    if (pendingUploadsRef.current.size > 0) {
      await Promise.allSettled(Array.from(pendingUploadsRef.current.values()));
    }
    const current = imagesRef.current;
    setPendingImages(() => []);
    current.forEach((img) => URL.revokeObjectURL(img.localUrl));
    return current
      .filter((img) => img.uploaded && img.url)
      .map((img) => ({
        type: 'file' as const,
        mediaType: (img.file.type || 'image/jpeg') as `image/${string}`,
        url: img.url!,
        filename: img.file.name,
      }));
  }, [setPendingImages]);

  // --- Simulator screenshot (Swift projects) ---
  // The SwiftSimulatorPreview is a sibling component that owns the stream. It
  // can't be reached through props from here, so the two talk over window
  // events (the pattern this codebase uses for cross-component signals),
  // scoped by projectId: it broadcasts `swift-sim-availability` whenever a
  // live frame becomes (un)grabbable, and answers a capture request with the
  // frame.
  const [simShotAvailable, setSimShotAvailable] = useState(false);
  const [capturingSimShot, setCapturingSimShot] = useState(false);
  useEffect(() => {
    if (!isSwift) return;
    const onAvail = (e: Event) => {
      const d = (e as CustomEvent<{ projectId: string; available: boolean }>).detail;
      if (!d || d.projectId !== projectId) return;
      setSimShotAvailable(Boolean(d.available));
    };
    window.addEventListener('swift-sim-availability', onAvail);
    // Ask once, in case the simulator went live before this listener attached.
    window.dispatchEvent(new CustomEvent('swift-sim-availability-query', { detail: { projectId } }));
    return () => window.removeEventListener('swift-sim-availability', onAvail);
  }, [isSwift, projectId]);

  const captureSimShot = useCallback(() => {
    if (!simShotAvailable || capturingSimShot) return;
    if (pendingImages.length >= MAX_IMAGES) {
      toast({ title: `Maximum ${MAX_IMAGES} images per message` });
      return;
    }
    setCapturingSimShot(true);
    const requestId = crypto.randomUUID();
    const pending: { settled: boolean; timer?: ReturnType<typeof setTimeout> } = { settled: false };

    const finish = (result: { blob?: Blob; error?: string }) => {
      if (pending.settled) return;
      pending.settled = true;
      window.removeEventListener('swift-sim-capture-response', onResp);
      if (pending.timer) clearTimeout(pending.timer);
      setCapturingSimShot(false);
      if (result.error || !result.blob) {
        toast({ title: "Couldn't capture the simulator", description: result.error ?? 'No frame available yet.' });
        return;
      }
      const ext = result.blob.type === 'image/png' ? 'png' : 'jpg';
      enqueueImageFile(new File([result.blob], `simulator-${Date.now()}.${ext}`, { type: result.blob.type || 'image/jpeg' }));
    };

    function onResp(e: Event) {
      const d = (e as CustomEvent<{ projectId: string; requestId: string; blob?: Blob; error?: string }>).detail;
      if (!d || d.projectId !== projectId || d.requestId !== requestId) return;
      finish({ blob: d.blob, error: d.error });
    }

    window.addEventListener('swift-sim-capture-response', onResp);
    pending.timer = setTimeout(() => finish({ error: 'The preview did not respond. Make sure it is running.' }), 5000);
    window.dispatchEvent(new CustomEvent('swift-sim-capture-request', { detail: { projectId, requestId } }));
  }, [simShotAvailable, capturingSimShot, pendingImages.length, projectId, enqueueImageFile, toast]);

  return {
    pendingImages,
    fileInputRef,
    handleFileSelect,
    removeImage,
    clearImages,
    takeImages,
    simShotAvailable,
    capturingSimShot,
    captureSimShot,
  };
}
