/** Small helpers shared by the /api/hackathon-admin route handlers. */
import { NextResponse } from "next/server";
import type { ActionResult } from "./admin-actions";
import { isUuid } from "./shared";

export function respond<T>(result: ActionResult<T>, status = 200): NextResponse {
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, ...(result.fields ? { fields: result.fields } : {}) },
      { status: result.status },
    );
  }
  return NextResponse.json({ ok: true, ...(result.value && typeof result.value === "object" ? result.value : {}) }, { status });
}

export function notFound(): NextResponse {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

/** Route params are ids from the URL: anything that isn't one is a 404, not a query. */
export function validIds(...ids: string[]): boolean {
  return ids.every(isUuid);
}

export async function readBody(request: Request): Promise<unknown> {
  return request.json().catch(() => ({}));
}

export const NO_STORE = { headers: { "Cache-Control": "no-store" } };
