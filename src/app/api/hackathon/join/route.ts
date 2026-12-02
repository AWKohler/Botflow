/**
 * POST /api/hackathon/join  { code, displayName? }
 *
 * Enter a hackathon with its join code.
 */
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth/server";
import { requireSameOrigin } from "@/lib/auth/policy";
import { getIdentityUser } from "@/lib/auth/directory";
import { enforce, identifierFor } from "@/lib/rate-limit";
import { JOIN_CODE_LENGTH, normalizeJoinCode } from "@/lib/hackathon/shared";
import { joinHackathon } from "@/lib/hackathon/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const { userId, actor } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (actor) return NextResponse.json({ error: "Not available while impersonating." }, { status: 403 });
  if (!requireSameOrigin(req)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  // Codes are short: bound guessing per user.
  const blocked = await enforce(identifierFor(userId, req), "oauthExchange");
  if (blocked) return blocked;

  const body = (await req.json().catch(() => ({}))) as { code?: unknown; displayName?: unknown };
  const code = typeof body.code === "string" ? normalizeJoinCode(body.code) : "";
  if (code.length !== JOIN_CODE_LENGTH) {
    return NextResponse.json({ error: "Enter the six-character code from the organizer." }, { status: 400 });
  }
  let displayName = typeof body.displayName === "string" ? body.displayName.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  if (!displayName) {
    const user = await getIdentityUser(userId).catch(() => null);
    displayName =
      user?.fullName?.trim() || user?.username || user?.primaryEmailAddress.emailAddress.split("@")[0] || "Contestant";
  }

  try {
    const result = await joinHackathon(userId, code, displayName);
    if (!result.ok) {
      const status = result.reason === "bad_code" ? 404 : 409;
      return NextResponse.json({ error: result.message, reason: result.reason }, { status });
    }
    return NextResponse.json({ ok: true, hackathonId: result.hackathon.id, name: result.hackathon.name });
  } catch (err) {
    console.error("POST /api/hackathon/join failed:", err);
    return NextResponse.json({ error: "Couldn't join the hackathon. Try again." }, { status: 500 });
  }
}
