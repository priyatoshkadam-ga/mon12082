import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";

export async function PATCH(req: NextRequest, { params }: { params: { alertId: string } }) {
  const body = await req.json();

  if (body.status === "acked") {
    await pool.query(
      "update alerts set status = 'acked', acknowledged_at = now() where id = $1",
      [params.alertId]
    );
  } else if (body.status === "resolved") {
    await pool.query(
      "update alerts set status = 'resolved', resolved_at = now() where id = $1",
      [params.alertId]
    );
  } else if (body.status === "open") {
    await pool.query(
      "update alerts set status = 'open', acknowledged_at = null, resolved_at = null where id = $1",
      [params.alertId]
    );
  } else {
    return NextResponse.json({ error: "status must be 'open', 'acked', or 'resolved'" }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
}
