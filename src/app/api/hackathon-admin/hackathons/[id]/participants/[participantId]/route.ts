/**
 * /api/hackathon-admin/hackathons/[id]/participants/[participantId]
 * GET   → one contestant up close: their projects, the dev server to look at,
 *         the conversation with the agent (read only) and their usage.
 *         `?projectId=` picks which of their projects.
 * PATCH → { status?: "active" | "removed", budgetUsd?, displayName? }
 */
import { NextResponse } from "next/server";
import { adminParticipantDetail, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { updateParticipant } from "@/lib/hackathon/admin-actions";
import { NO_STORE, notFound, readBody, respond, validIds } from "@/lib/hackathon/admin-http";
import { isUuid } from "@/lib/hackathon/shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { params: Promise<{ id: string; participantId: string }> };

export async function GET(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: false });
  if (admin instanceof NextResponse) return admin;
  const { id, participantId } = await params;
  if (!validIds(id, participantId)) return notFound();
  const projectId = new URL(request.url).searchParams.get("projectId");
  const detail = await adminParticipantDetail(id, participantId, isUuid(projectId) ? projectId : null);
  return detail ? NextResponse.json(detail, NO_STORE) : notFound();
}

export async function PATCH(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id, participantId } = await params;
  if (!validIds(id, participantId)) return notFound();
  return respond(await updateParticipant(id, participantId, await readBody(request)));
}
