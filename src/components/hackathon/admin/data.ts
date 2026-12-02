'use client';

/**
 * Data access for the hackathon admin pages: one fetch helper that turns an
 * error response into a thrown ApiError, and polling hooks for the setup
 * payload and the live board.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminDetailResponse, AdminJudgingResponse, AdminLiveResponse } from '@/lib/hackathon/admin-types';

export const ADMIN_API = '/api/hackathon-admin/hackathons';

export class ApiError extends Error {
  status: number;
  /** Field → problem, when the server checked a form. */
  fields: Record<string, string>;
  constructor(message: string, status: number, fields: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

/**
 * Call the admin API. `path` is relative to /api/hackathon-admin/hackathons
 * ("" for the collection, "/<id>/control", …). Throws ApiError on a non-2xx.
 */
export async function adminApi<T = { ok: true }>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const res = await fetch(`${ADMIN_API}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    cache: 'no-store',
    signal: init.signal,
    ...(init.body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      typeof data.error === 'string' ? data.error : `Request failed (${res.status})`,
      res.status,
      (data.fields as Record<string, string> | undefined) ?? {},
    );
  }
  return data as T;
}

export interface Polled<T> {
  data: T | null;
  /** Only set while there is nothing to show yet. */
  error: string | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

/**
 * Fetch `path` now and every `intervalMs` while the tab is visible (0 = once).
 * Keeps showing the last good answer if a refresh fails.
 */
export function useAdminPoll<T>(path: string | null, intervalMs: number): Polled<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const pathRef = useRef(path);
  pathRef.current = path;

  const load = useCallback(async () => {
    const current = pathRef.current;
    if (!current) return;
    try {
      const next = await adminApi<T>(current);
      if (pathRef.current !== current) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (pathRef.current !== current) return;
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      if (pathRef.current === current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!path) {
      setData(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState !== 'hidden') await load();
      if (!stopped && intervalMs > 0) timer = setTimeout(tick, intervalMs * (0.9 + Math.random() * 0.2));
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [path, intervalMs, load]);

  return { data, error: data ? null : error, loading, refresh: load };
}

/** The hackathon, its lineup and its connections. Refreshed every 15s and after each change. */
export function useAdminDetail(id: string): Polled<AdminDetailResponse> {
  return useAdminPoll<AdminDetailResponse>(`/${id}`, 15_000);
}

/** The live board. */
export function useAdminLive(id: string, intervalMs = 4_000): Polled<AdminLiveResponse> {
  return useAdminPoll<AdminLiveResponse>(`/${id}/live`, intervalMs);
}

export function useAdminJudging(id: string, intervalMs = 8_000): Polled<AdminJudgingResponse> {
  return useAdminPoll<AdminJudgingResponse>(`/${id}/judging`, intervalMs);
}

/* -------------------------------- formatters ------------------------------- */

/** Millionths of a dollar → "$1,204", "$12.40", "$0.0031". */
export function fmtMicros(micros: number): string {
  const usd = micros / 1_000_000;
  const abs = Math.abs(usd);
  const digits = abs === 0 ? 0 : abs >= 1000 ? 0 : abs >= 1 ? 2 : abs >= 0.01 ? 2 : 4;
  return usd.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** 2841 → "2,841", 48200 → "48K", 1240000 → "1.2M". */
export function fmtTokens(n: number): string {
  const trim = (v: number) => v.toFixed(1).replace(/\.0$/, '');
  if (Math.abs(n) >= 1_000_000_000) return `${trim(n / 1_000_000_000)}B`;
  if (Math.abs(n) >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (Math.abs(n) >= 10_000) return `${Math.round(n / 1_000)}K`;
  return n.toLocaleString('en-US');
}

/** "just now", "4m ago", "2h ago". */
export function fmtAgo(at: number | null | undefined, now = Date.now()): string {
  if (!at) return 'never';
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
