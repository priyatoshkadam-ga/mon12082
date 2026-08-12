import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";

export async function GET(_req: NextRequest, { params }: { params: { siteId: string } }) {
  const res = await pool.query(
    `select id, vendor, event_name, status, page_path, failure_reason, created_at
     from tag_events
     where site_id = $1
     order by created_at desc
     limit 100`,
    [params.siteId]
  );
  return NextResponse.json({ events: res.rows });
}
