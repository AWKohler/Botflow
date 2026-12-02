/**
 * POST /api/hackathon/submit  { hackathonId, projectId | null, note? }
 *
 * Choose which hackathon project a contestant enters (null withdraws it).
 */
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth/server";
import { requireSameOrigin } from "@/lib/auth/policy";
import { isUuid } from "@/lib/hackathon/shared";
import { submitToHackathon } from "@/lib/hackathon/state";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const { userId, actor } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (actor) return NextResponse.json({ error: "Not available while impersonating." }, { status: 403 });
  if (!requireSameOrigin(req)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });

  const body = (await req.json().catch(() => ({}))) as { hackathonId?: unknown; projectId?: unknown; note?: unknown };
  if (!isUuid(body.hackathonId) || (body.projectId !== null && !isUuid(body.projectId))) {
    return NextResponse.json({ error: "Pick a project to submit." }, { status: 400 });
  }
  try {
    const result = await submitToHackathon({
      userId,
      hackathonId: body.hackathonId,
      projectId: body.projectId as string | null,
      note: typeof body.note === "string" ? body.note : null,
    });
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("POST /api/hackathon/submit failed:", err);
    return NextResponse.json({ error: "Couldn't save your submission. Try again." }, { status: 500 });
  }
}
