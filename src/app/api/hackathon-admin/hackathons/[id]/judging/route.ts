/**
 * /api/hackathon-admin/hackathons/[id]/judging
 * GET → the submissions with their scores, best first, and who hasn't submitted.
 * PUT → { scores?: [{ participantId, criterionId, judge, score | null }],
 *         awards?: [{ id, title, participantId }], reveal?: { awardId, revealed } }
 * (Criteria are a hackathon setting: PATCH …/hackathons/[id].)
 */
import { NextResponse } from "next/server";
import { adminJudging, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { updateJudging } from "@/lib/hackathon/admin-actions";
import { NO_STORE, notFound, readBody, respond, validIds } from "@/lib/hackathon/admin-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: false });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  const judging = await adminJudging(id);
  return judging ? NextResponse.json(judging, NO_STORE) : notFound();
}

export async function PUT(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  return respond(await updateJudging(id, await readBody(request)));
}
