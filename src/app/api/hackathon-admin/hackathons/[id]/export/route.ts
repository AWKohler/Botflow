/**
 * GET /api/hackathon-admin/hackathons/[id]/export
 *
 * The usage ledger as CSV: one row per contestant and model, with the list
 * price and who paid (the hackathon's keys, or a Claude/ChatGPT plan).
 */
import { NextResponse } from "next/server";
import { adminLive, requireHackathonAdmin } from "@/lib/hackathon/admin";
import { notFound, validIds } from "@/lib/hackathon/admin-http";
import { usageReport } from "@/lib/hackathon/spend";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Quote for CSV, and keep a spreadsheet from running a name as a formula. */
function cell(value: string | number): string {
  const text = String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireHackathonAdmin(request, { write: false });
  if (admin instanceof NextResponse) return admin;
  const { id } = await params;
  if (!validIds(id)) return notFound();
  const live = await adminLive(id);
  if (!live) return notFound();
  const report = await usageReport(id);
  const who = new Map(live.participants.map((p) => [p.userId, p]));
  const usd = (micros: number) => (micros / 1_000_000).toFixed(4);
  const lines = [
    ["contestant", "email", "model", "paid_by", "requests", "tokens_in", "tokens_out", "cached_read", "cache_write", "list_price_usd", "billed_usd"]
      .join(","),
  ];
  for (const row of report.rows) {
    const p = who.get(row.userId);
    lines.push(
      [
        cell(p?.name ?? row.userId),
        cell(p?.email ?? ""),
        cell(row.modelLabel),
        row.funding === "plan" ? "plan" : "api",
        row.totals.requests,
        row.totals.tokensIn,
        row.totals.tokensOut,
        row.totals.cachedTokensRead,
        row.totals.cachedTokensWrite,
        usd(row.totals.costMicros),
        usd(row.totals.billedMicros),
      ].join(","),
    );
  }
  const name = live.hackathon.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "hackathon";
  return new NextResponse(lines.join("\n") + "\n", {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}-usage.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
