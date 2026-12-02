/**
 * /api/hackathon-admin/hackathons/[id]/models
 * POST → add an entry to the lineup.
 * PUT  → { order: [modelId…] } reorder it.
 * (The lineup itself comes with GET …/hackathons/[id].)
 */
import { NextResponse } from "next/server";
import { requireHackathonAdmin } from "@/lib/hackathon/admin";
import { createModel, reorderModels } from "@/lib/hackathon/admin-actions";
import { notFound, readBody, respond, validIds } from "@/lib/hackathon/admin-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  return respond(await createModel(id, await readBody(request)), 201);
}

export async function PUT(request: Request, { params }: Params) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  return respond(await reorderModels(id, await readBody(request)));
}
