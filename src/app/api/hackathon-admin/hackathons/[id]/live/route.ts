/**
 * GET /api/hackathon-admin/hackathons/[id]/live
 *
 * The board: every contestant, what their projects are doing right now (agent
 * running, dev server up, editor open), usage and cost, the feed and the burn
 * chart. Polled every few seconds by the admin page and the stage. Reads the
 * database and Redis only: it never wakes a sandbox.
 */
import { NextResponse } from "next/server";
import { adminLive, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { NO_STORE, notFound, validIds } from "@/lib/hackathon/admin-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireHackathonAdmin(request, { write: false });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  const live = await adminLive(id);
  return live ? NextResponse.json(live, NO_STORE) : notFound();
}
