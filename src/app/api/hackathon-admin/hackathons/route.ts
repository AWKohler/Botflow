/**
 * /api/hackathon-admin/hackathons
 * GET  → every hackathon, newest first.
 * POST → create one (a draft, with a fresh join code).
 * Platform admin only (404 for anyone else).
 */
import { NextResponse } from "next/server";
import { listHackathonsForAdmin, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { createHackathon } from "@/lib/hackathon/admin-actions";
import { NO_STORE, readBody, respond } from "@/lib/hackathon/admin-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const admin = await requireHackathonAdmin(request, { write: false });
  if (admin instanceof NextResponse) return admin;
  return NextResponse.json({ serverNow: Date.now(), hackathons: await listHackathonsForAdmin() }, NO_STORE);
}

export async function POST(request: Request) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  return respond(await createHackathon(admin.adminId, await readBody(request)), 201);
}
