/**
 * GET /api/hackathon[?projectId=…]
 *
 * Everything a signed-in browser needs to know about hackathons: whether to
 * show the tab, and, for a contestant, the clock, the model lineup, their
 * projects and submission. Polled every few seconds while the editor or the
 * Hackathon page is open (src/components/hackathon/use-hackathon.ts).
 */
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth/server";
import { hackathonStateFor } from "@/lib/hackathon/state";
import { EMPTY_HACKATHON_STATE, isUuid } from "@/lib/hackathon/shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const projectId = req.nextUrl.searchParams.get("projectId");
  try {
    return NextResponse.json(await hackathonStateFor(userId, isUuid(projectId) ? projectId : null), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    // Hackathons are an extra: never break the page that asked.
    console.error("GET /api/hackathon failed:", err);
    return NextResponse.json({ ...EMPTY_HACKATHON_STATE, serverNow: Date.now() });
  }
}
