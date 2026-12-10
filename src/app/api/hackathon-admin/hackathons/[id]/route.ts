/**
 * /api/hackathon-admin/hackathons/[id]
 * GET    → the hackathon, its model lineup and its connections.
 * PATCH  → change its settings.
 * DELETE → delete it (not while its clock is running).
 */
import { NextResponse } from "next/server";
import { adminDetail, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { deleteHackathon, updateHackathon } from "@/lib/hackathon/admin-actions";
import { NO_STORE, notFound, readBody, respond, validIds } from "@/lib/hackathon/admin-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: false });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  const detail = await adminDetail(id, new URL(request.url).origin, admin.owner);
  return detail ? NextResponse.json(detail, NO_STORE) : notFound();
}

export async function PATCH(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  return respond(await updateHackathon(id, await readBody(request)));
}

export async function DELETE(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  return respond(await deleteHackathon(id));
}
