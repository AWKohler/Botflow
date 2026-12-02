/**
 * /api/hackathon-admin/hackathons/[id]/models/[modelId]
 * PATCH  → change the entry (switch it on or off, rename it, swap what serves it).
 * DELETE → remove it from the lineup.
 * POST   → send one test request the way a contestant's agent would reach it.
 */
import { NextResponse } from "next/server";
import { loadHackathon, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { deleteModel, updateModel } from "@/lib/hackathon/admin-actions";
import { notFound, readBody, respond, validIds } from "@/lib/hackathon/admin-http";
import { testHackathonModel } from "@/lib/hackathon/model-test";
import { getModels, touchHackathon } from "@/lib/hackathon/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

type Params = { params: Promise<{ id: string; modelId: string }> };

export async function PATCH(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id, modelId } = await params;
  if (!validIds(id, modelId)) return notFound();
  return respond(await updateModel(id, modelId, await readBody(request)));
}

export async function DELETE(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id, modelId } = await params;
  if (!validIds(id, modelId)) return notFound();
  return respond(await deleteModel(id, modelId));
}

export async function POST(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id, modelId } = await params;
  if (!validIds(id, modelId)) return notFound();
  const hackathon = await loadHackathon(id);
  if (!hackathon) return notFound();
  // Test what is stored now, not a cached copy from before the admin's last edit.
  await touchHackathon(id);
  const entry = (await getModels(id)).find((m) => m.id === modelId);
  if (!entry) return notFound();
  return NextResponse.json(await testHackathonModel(hackathon, entry, admin.adminId));
}
