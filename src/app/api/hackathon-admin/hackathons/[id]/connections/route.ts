/**
 * POST /api/hackathon-admin/hackathons/[id]/connections  { provider, action, … }
 *
 * The hackathon's own sign-ins, kept apart from the admin's personal ones:
 *   claude   start → { authUrl, verifier } · exchange { code, verifier } · disconnect
 *   chatgpt  start → device code · poll { device_auth_id, user_code } → { status } · disconnect
 *   convex   disconnect   (connecting goes through /api/oauth/convex/start?hackathon=<id>)
 *   relay    save { url, rotate? } → { secret } once · test → { ok, message }
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { loadHackathon, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { saveRelay, testRelay } from "@/lib/hackathon/admin-actions";
import { notFound, readBody, respond, validIds } from "@/lib/hackathon/admin-http";
import { touchHackathon } from "@/lib/hackathon/store";
import { hackathonPrincipal } from "@/lib/hackathon/turn";
import { CodexSignInBusyError } from "@/lib/codex-oauth";
import { completeClaudeSignIn, disconnectClaude, startClaudeSignIn } from "@/lib/oauth/claude-connect";
import { disconnectCodex, pollCodexSignIn, startCodexSignIn } from "@/lib/oauth/codex-connect";
import { clearUserCredentials } from "@/lib/user-credentials";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// A ChatGPT check can wait ~40s for the sign-in lock, then two calls of 10s.
export const maxDuration = 90;

const schema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("claude"),
    action: z.enum(["start", "exchange", "disconnect"]),
    code: z.string().max(2_000).optional(),
    verifier: z.string().max(500).optional(),
  }),
  z.object({
    provider: z.literal("chatgpt"),
    action: z.enum(["start", "poll", "disconnect"]),
    device_auth_id: z.string().max(500).optional(),
    user_code: z.string().max(100).optional(),
  }),
  z.object({ provider: z.literal("convex"), action: z.literal("disconnect") }),
  z.object({
    provider: z.literal("relay"),
    action: z.enum(["save", "test"]),
    url: z.string().max(500).nullable().optional(),
    rotate: z.boolean().optional(),
  }),
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  const parsed = schema.safeParse(await readBody(request));
  if (!parsed.success) return NextResponse.json({ error: "Unknown connection action." }, { status: 400 });
  const hackathon = await loadHackathon(id);
  if (!hackathon) return notFound();
  const input = parsed.data;
  const principal = hackathonPrincipal(id);

  try {
    if (input.provider === "claude") {
      if (input.action === "start") return NextResponse.json(startClaudeSignIn());
      if (input.action === "disconnect") {
        await disconnectClaude(principal);
        await touchHackathon(id);
        return NextResponse.json({ ok: true });
      }
      if (!input.code?.trim() || !input.verifier?.trim()) {
        return NextResponse.json({ error: "Paste the code Claude showed you." }, { status: 400 });
      }
      if (!(await completeClaudeSignIn(principal, input.code, input.verifier))) {
        return NextResponse.json(
          { error: "Claude didn't accept that code. Make sure you copied all of it and try again." },
          { status: 400 },
        );
      }
      await touchHackathon(id);
      return NextResponse.json({ ok: true });
    }

    if (input.provider === "chatgpt") {
      if (input.action === "start") {
        const started = await startCodexSignIn();
        return started
          ? NextResponse.json(started)
          : NextResponse.json({ error: "OpenAI didn't start the sign-in. Try again." }, { status: 502 });
      }
      if (input.action === "disconnect") {
        await disconnectCodex(principal);
        await touchHackathon(id);
        return NextResponse.json({ ok: true });
      }
      if (!input.device_auth_id || !input.user_code) {
        return NextResponse.json({ error: "Missing device code." }, { status: 400 });
      }
      const status = await pollCodexSignIn(principal, input.device_auth_id, input.user_code);
      if (status === "success") await touchHackathon(id);
      return NextResponse.json({ status });
    }

    if (input.provider === "convex") {
      await clearUserCredentials(principal, [
        "convexOAuthAccessToken",
        "convexOAuthRefreshToken",
        "convexOAuthExpiresAt",
        "convexTeamId",
      ]);
      await touchHackathon(id);
      return NextResponse.json({ ok: true });
    }

    if (input.action === "test") return NextResponse.json(await testRelay(hackathon));
    return respond(await saveRelay(id, { url: input.url ?? null, rotate: input.rotate }));
  } catch (err) {
    if (err instanceof CodexSignInBusyError) {
      return NextResponse.json({ error: err.message }, { status: 503, headers: { "Retry-After": "5" } });
    }
    console.error("POST /api/hackathon-admin connections failed:", err);
    return NextResponse.json({ error: "That didn't work. Try again." }, { status: 500 });
  }
}
