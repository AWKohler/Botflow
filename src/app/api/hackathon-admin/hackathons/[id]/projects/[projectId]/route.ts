/**
 * POST /api/hackathon-admin/hackathons/[id]/projects/[projectId]
 *
 * Start a hackathon project's dev server so it can be shown (judging, the
 * stage) after its owner has gone and the sandbox has slept. Unlike the rest
 * of the admin API this does wake the sandbox, which is the point. Only a
 * project that belongs to this hackathon.
 */
import { NextResponse } from "next/server";
import { projectInHackathon, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { notFound, validIds } from "@/lib/hackathon/admin-http";
import { startSandboxDevServer } from "@/lib/workspace-control";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: Request, { params }: { params: Promise<{ id: string; projectId: string }> }) {
  const admin = await requireHackathonAdmin(request, { write: true });
  if (admin instanceof NextResponse) return admin;
  const { id, projectId } = await params;
  if (!validIds(id, projectId) || !(await projectInHackathon(id, projectId))) return notFound();
  try {
    const started = await startSandboxDevServer(projectId, {});
    if (!started.ok || !started.previewUrl) {
      return NextResponse.json({ error: started.message || "The project didn't start." }, { status: 502 });
    }
    return NextResponse.json({ ok: true, previewUrl: started.previewUrl });
  } catch (err) {
    console.error("POST /api/hackathon-admin project start failed:", err);
    return NextResponse.json({ error: "The project didn't start." }, { status: 500 });
  }
}
