/**
 * "Test" on a lineup entry: send one tiny request the way a contestant's
 * agent would reach it (same credential, same endpoint, through the relay
 * when the entry uses it) and report what came back. Nothing is recorded as
 * usage. A plan-backed entry is checked by refreshing its sign-in instead: a
 * plan only answers its vendor's own agent.
 */
import { getFreshAnthropicAccessToken } from "@/lib/anthropic-oauth";
import { getFreshCodexCredentials } from "@/lib/codex-oauth";
import { getUserCredentials } from "@/lib/user-credentials";
import { LLM_PROXY_PROVIDERS, type UsageDialect } from "@/lib/agent/llm-proxy/providers";
import { fetchHackathonUpstream, prepareHackathonUpstream, type HackathonProxyContext } from "./proxy";
import type { HackathonRuntime, ModelRuntime } from "./store";
import { entryProblem, hackathonPrincipal, proxyProviderForEntry } from "./turn";

export interface ModelTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  /** HTTP status the model's server answered with. */
  status?: number;
  /** The start of the model's reply, or of the server's error. */
  sample?: string;
}

const PROMPT = "Reply with the single word: ready";

function testRequest(entry: ModelRuntime): { subpath: string; body: Record<string, unknown>; headers?: Record<string, string> } | null {
  const provider = proxyProviderForEntry(entry);
  if (!provider) return null;
  const model = entry.apiModelId;
  const anthropic = {
    subpath: "v1/messages",
    body: { model, max_tokens: 64, messages: [{ role: "user", content: PROMPT }] },
    headers: { "anthropic-version": "2023-06-01" },
  };
  const responses = (subpath: string) => ({ subpath, body: { model, input: PROMPT, max_output_tokens: 512, store: false } });
  const chat = (subpath: string) => ({ subpath, body: { model, messages: [{ role: "user", content: PROMPT }] } });

  if (entry.harness === "claude-code") return anthropic;
  if (entry.harness === "codex") return responses(provider === "openai" ? "v1/responses" : "responses");
  // OpenCode
  if (provider === "anthropic") return anthropic;
  if (provider === "openai") return responses("v1/responses");
  if (provider === "google") {
    return {
      subpath: `v1beta/models/${model}:generateContent`,
      body: { contents: [{ role: "user", parts: [{ text: PROMPT }] }] },
    };
  }
  return chat(provider === "custom" ? "chat/completions" : "v1/chat/completions");
}

/** Pull the reply's text out of any of the response shapes above. */
function replyText(dialect: UsageDialect, data: unknown): string {
  const d = data as Record<string, unknown> | null;
  if (!d || typeof d !== "object") return "";
  try {
    if (dialect === "anthropic") {
      const content = d.content as { type?: string; text?: string }[] | undefined;
      return (content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    }
    if (dialect === "google") {
      const parts = (d.candidates as { content?: { parts?: { text?: string }[] } }[] | undefined)?.[0]?.content?.parts;
      return (parts ?? []).map((p) => p.text ?? "").join("");
    }
    if (dialect === "openai-responses") {
      if (typeof d.output_text === "string") return d.output_text;
      const output = d.output as { type?: string; content?: { type?: string; text?: string }[] }[] | undefined;
      return (output ?? [])
        .flatMap((o) => o.content ?? [])
        .map((c) => c.text ?? "")
        .join("");
    }
    const message = (d.choices as { message?: { content?: unknown } }[] | undefined)?.[0]?.message;
    return typeof message?.content === "string" ? message.content : "";
  } catch {
    return "";
  }
}

export async function testHackathonModel(hackathon: HackathonRuntime, entry: ModelRuntime, adminId: string): Promise<ModelTestResult> {
  const problem = await entryProblem(hackathon, entry);
  if (problem) return { ok: false, message: problem };

  if (entry.source === "claude-plan" || entry.source === "chatgpt-plan") {
    const principal = hackathonPrincipal(hackathon.id);
    const creds = await getUserCredentials(principal);
    const fresh =
      entry.source === "claude-plan"
        ? await getFreshAnthropicAccessToken(
            {
              claudeOAuthAccessToken: creds.claudeOAuthAccessToken,
              claudeOAuthRefreshToken: creds.claudeOAuthRefreshToken,
              claudeOAuthExpiresAt: creds.claudeOAuthExpiresAt,
            },
            principal,
          )
        : await getFreshCodexCredentials(
            {
              codexOAuthAccessToken: creds.codexOAuthAccessToken,
              codexOAuthRefreshToken: creds.codexOAuthRefreshToken,
              codexOAuthExpiresAt: creds.codexOAuthExpiresAt,
            },
            principal,
          );
    const plan = entry.source === "claude-plan" ? "Claude" : "ChatGPT";
    return fresh
      ? { ok: true, message: `The ${plan} sign-in is good. The plan only answers its own agent, so the real check is a turn in a project.` }
      : { ok: false, message: `The ${plan} sign-in has expired or was revoked. Connect it again.` };
  }

  const provider = proxyProviderForEntry(entry);
  const request = testRequest(entry);
  if (!provider || !request) return { ok: false, message: "This model has nothing to serve it." };
  const dialect = LLM_PROXY_PROVIDERS[provider].dialectForPath(request.subpath);
  const headers = new Headers({ "content-type": "application/json", ...(request.headers ?? {}) });
  const ctx: HackathonProxyContext = {
    hackathon,
    entry,
    participant: { id: "", userId: adminId, status: "active", displayName: null, budgetUsd: null },
    limits: { model: null, model_user: null, total: null, user: null },
  };
  const upstream = await prepareHackathonUpstream(ctx, provider, request.subpath, "", dialect, adminId, headers);
  if (!upstream.ok) return { ok: false, message: upstream.message };

  const started = Date.now();
  let res: Response;
  try {
    res = await fetchHackathonUpstream(upstream, {
      method: "POST",
      headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return {
      ok: false,
      message: upstream.relay
        ? `Your computer's relay ${timedOut ? "didn't answer in time" : "couldn't be reached"}.`
        : `The model's server ${timedOut ? "didn't answer within 45 seconds" : "couldn't be reached"}.`,
    };
  }
  const latencyMs = Date.now() - started;
  const raw = await res.text().catch(() => "");
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      latencyMs,
      message: `The model's server answered with an error (HTTP ${res.status}).`,
      sample: raw.slice(0, 400),
    };
  }
  let data: unknown = null;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, status: res.status, latencyMs, message: "The server answered, but not with JSON. Check the base URL.", sample: raw.slice(0, 200) };
  }
  const reply = replyText(dialect, data).trim();
  return {
    ok: true,
    status: res.status,
    latencyMs,
    message: reply ? "The model answered." : "The server accepted the request (the reply had no text).",
    ...(reply ? { sample: reply.slice(0, 200) } : {}),
  };
}
