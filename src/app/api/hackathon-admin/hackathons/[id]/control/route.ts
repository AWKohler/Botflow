/**
 * POST /api/hackathon-admin/hackathons/[id]/control  { action, … }
 *
 * Run the event: open the lobby, start / pause / resume the clock, add or
 * remove time, end it, start judging, announce results, post an announcement,
 * make a new join code. See controlHackathon for the actions.
 */
import { NextResponse } from "next/server";
import { requireHackathonAdmin } from "@/lib/hackathon/admin";
import { controlHackathon } from "@/lib/hackathon/admin-actions";
import { notFound, readBody, respond, validIds } from "@/lib/hackathon/admin-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  return respond(await controlHackathon(id, await readBody(request)));
}
