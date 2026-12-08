import { auth } from "@/lib/auth/server";
import { NextResponse } from "next/server";
import { simulatorProvider } from "@/lib/simulator-provider";
import { availableSimDevices } from "@/lib/sim-hosts/routing";
import { BASE_SIM_DEVICE_MODELS } from "@/lib/sim-platform";
import { requireProjectAccess } from "@/lib/project-access";

export const dynamic = "force-dynamic";

/**
 * The devices this user can start a simulator on: the iPhone and the iPad
 * always, plus whatever else a host that may serve them has (the iPhone Duo
 * needs a Mac that can run it).
 *
 * Kept apart from /api/swift-preview/config because it asks the simulator
 * hosts how they are, which can take a moment: the preview must not wait on
 * that to appear, only the device picker's extra entry does.
 *
 * `?projectId=` answers for that project: a hackathon project may run on
 * hosts its hackathon picked.
 */
export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const asked = new URL(request.url).searchParams.get("projectId");
  const projectId = asked && (await requireProjectAccess(asked, userId).catch(() => null)) ? asked : undefined;
  let devices = [...BASE_SIM_DEVICE_MODELS];
  try {
    // A local Mac (Botflow Companion) runs the base two.
    if (simulatorProvider() === "cloud") devices = await availableSimDevices(userId, projectId);
  } catch (error) {
    console.error("[swift-preview/devices]", error);
  }
  return NextResponse.json({ devices }, { headers: { "Cache-Control": "private, no-store" } });
}
