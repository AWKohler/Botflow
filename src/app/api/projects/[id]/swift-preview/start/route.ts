import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth/server";
import { requireProjectAccess } from "@/lib/project-access";
import { tarSandboxProject } from "@/lib/vercel-sandbox";
import { materializeSwiftBuildConfig } from "@/lib/sandbox-env";
import {
  createSession,
  releaseSession,
  sessionWsUrl,
  uploadBuild,
} from "@/lib/sim-platform";
import { recordSwiftPreviewSession } from "@/lib/swift-preview-store";
import { canUseSwift, swiftProjectForbidden } from "@/lib/swift-access";
import { enforce, identifierFor } from "@/lib/rate-limit";
import type { SimDeviceModel, SimOrientation } from "@/lib/sim-platform";
import { simulatorProvider } from "@/lib/simulator-provider";
import { NoSimHostError, pickSimTarget, rememberSimRoute } from "@/lib/sim-hosts/routing";
import type { SimTarget } from "@/lib/sim-platform";

const DEVICE_MODELS: readonly SimDeviceModel[] = ["iPhone-16-Pro", "iPad-Pro", "iPhone-Duo"];
const ORIENTATIONS: readonly SimOrientation[] = ["portrait", "landscape"];

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const blocked = await enforce(identifierFor(userId, req), "deploy");
  if (blocked) return blocked;

  // Optional body: { deviceModel?, orientation? }. Defaults preserve the
  // original iPhone behavior when the browser sends nothing.
  const body = (await req.json().catch(() => ({}))) as {
    deviceModel?: string;
    orientation?: string;
  };
  const deviceModel = DEVICE_MODELS.includes(body.deviceModel as SimDeviceModel)
    ? (body.deviceModel as SimDeviceModel)
    : "iPhone-16-Pro";
  const orientation = ORIENTATIONS.includes(body.orientation as SimOrientation)
    ? (body.orientation as SimOrientation)
    : undefined;

  const { id: projectId } = await params;
  const access = await requireProjectAccess(projectId, userId);
  if (!access) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const { project } = access;
  if (project.platform !== "swift") {
    return NextResponse.json(
      { error: "Project platform must be 'swift'." },
      { status: 400 },
    );
  }
  // Beta-only runtime. Gates legacy swift projects owned by non-beta users.
  if (await swiftProjectForbidden(project)) {
    return NextResponse.json(
      { error: "Swift projects are currently in private beta." },
      { status: 403 },
    );
  }

  // Simulator streaming is a per-ACTOR entitlement even on shared projects:
  // editors need their own Pro/Max plan to use the sim; device builds stay
  // open to free editors (sharing decision 2026-07-06).
  if (access.role !== "owner" && !(await canUseSwift(userId))) {
    return NextResponse.json(
      { error: "The iOS simulator requires a Pro or Max plan. You can still build to your own device." },
      { status: 403 },
    );
  }

  let sessionId: string | null = null;
  let target: SimTarget | undefined;
  try {
    if (simulatorProvider() !== "cloud") {
      return NextResponse.json({ error: "Botflow’s Mac cloud is currently at capacity. Use Botflow Companion for local preview.", provider: "local" }, { status: 409 });
    }
    // The admin panel's simulator host registry decides which Mac serves
    // this user (src/lib/sim-hosts/routing.ts): one that has the device asked
    // for, which for the iPhone Duo is not every host.
    target = await pickSimTarget(userId, { deviceModel, projectId });
    const session = await createSession({ awaitBuild: true, deviceModel, orientation }, target);
    sessionId = session.sessionId;
    await rememberSimRoute("session", sessionId, target);
    recordSwiftPreviewSession(sessionId, userId, projectId);

    // Bake the project's Convex deployment URL into ConvexConfig.swift before
    // tarring (no-op for no-backend / unprovisioned / non-Swift projects), and
    // drop the /convex TS backend from the simulator upload — the Mac doesn't
    // build it.
    await materializeSwiftBuildConfig(projectId);
    const tarball = await tarSandboxProject(projectId, { excludeConvex: true });
    await uploadBuild(sessionId, tarball, {}, target);

    return NextResponse.json({
      sessionId,
      wsUrl: sessionWsUrl(sessionId, session.streamToken, target),
      tarBytes: tarball.length,
    });
  } catch (error) {
    if (sessionId) {
      // Best-effort cleanup — we don't want a stranded session holding a slot.
      await releaseSession(sessionId, target).catch(() => undefined);
    }
    if (error instanceof NoSimHostError) {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    const message = error instanceof Error ? error.message : "Failed to start preview";
    console.error("[swift-preview/start]", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
