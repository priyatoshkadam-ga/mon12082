import { NextResponse } from "next/server";
import { pool } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const res = await pool.query(
    `select a.*, s.domain from alerts a join sites s on s.id = a.site_id order by a.created_at desc limit 200`
  );
  return NextResponse.json({ alerts: res.rows });
}
