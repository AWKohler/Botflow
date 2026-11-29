'use client';

import { useCallback, useEffect, useState } from 'react';

/**
 * Which model providers the signed-in user can run, from /api/user-settings
 * (booleans only; no keys reach the browser). Null means "not loaded yet".
 * Refreshes when the settings modal closes, since that is where they change.
 */
export interface ProviderCreds {
  hasOpenAIKey: boolean | null;
  hasAnthropicKey: boolean | null;
  hasClaudeOAuth: boolean | null;
  hasCodexOAuth: boolean | null;
  hasFireworksKey: boolean | null;
  hasGoogleKey: boolean | null;
  hasXaiKey: boolean | null;
  hasTogetherKey: boolean | null;
  /** Server flag (USE_TOGETHER_KIMI): Kimi K2.7 is served by Together AI, not Fireworks. */
  useTogetherKimi: boolean;
}

const UNKNOWN: ProviderCreds = {
  hasOpenAIKey: null,
  hasAnthropicKey: null,
  hasClaudeOAuth: null,
  hasCodexOAuth: null,
  hasFireworksKey: null,
  hasGoogleKey: null,
  hasXaiKey: null,
  hasTogetherKey: null,
  useTogetherKimi: false,
};

export function useProviderCreds(): ProviderCreds {
  const [creds, setCreds] = useState<ProviderCreds>(UNKNOWN);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/user-settings');
      if (!res.ok) return;
      const data = (await res.json()) as Record<string, unknown>;
      setCreds({
        hasOpenAIKey: Boolean(data.hasOpenAIKey),
        hasAnthropicKey: Boolean(data.hasAnthropicKey),
        hasClaudeOAuth: Boolean(data.hasClaudeOAuth),
        hasCodexOAuth: Boolean(data.hasCodexOAuth),
        hasFireworksKey: Boolean(data.hasFireworksKey),
        hasGoogleKey: Boolean(data.hasGoogleKey),
        hasXaiKey: Boolean(data.hasXaiKey),
        hasTogetherKey: Boolean(data.hasTogetherKey),
        useTogetherKimi: Boolean(data.useTogetherKimi),
      });
    } catch {
      /* keep the last known flags */
    }
  }, []);

  useEffect(() => {
    void load();
    const onClosed = () => void load();
    window.addEventListener('settings-closed', onClosed);
    return () => window.removeEventListener('settings-closed', onClosed);
  }, [load]);

  return creds;
}
