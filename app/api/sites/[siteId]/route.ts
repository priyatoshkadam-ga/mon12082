import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";

export async function GET(_req: NextRequest, { params }: { params: { siteId: string } }) {
  const siteRes = await pool.query("select * from sites where id = $1", [params.siteId]);
  if (siteRes.rows.length === 0) return NextResponse.json({ error: "not found" }, { status: 404 });

  const allowRes = await pool.query("select domain from allowlisted_domains where site_id = $1", [params.siteId]);
  const findingsRes = await pool.query(
    "select * from script_findings where site_id = $1 order by created_at desc limit 20",
    [params.siteId]
  );

  return NextResponse.json({ site: siteRes.rows[0], allowlist: allowRes.rows, findings: findingsRes.rows });
}

export async function PATCH(req: NextRequest, { params }: { params: { siteId: string } }) {
  const body = await req.json();

  if (Array.isArray(body.allowlist)) {
    await pool.query("delete from allowlisted_domains where site_id = $1", [params.siteId]);
    for (const domain of body.allowlist as string[]) {
      if (domain.trim()) {
        await pool.query("insert into allowlisted_domains (site_id, domain) values ($1,$2) on conflict do nothing", [
          params.siteId,
          domain.trim()
        ]);
      }
    }
  }

  if (body.status) {
    await pool.query("update sites set status = $1 where id = $2", [body.status, params.siteId]);
  }

  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: NextRequest, { params }: { params: { siteId: string } }) {
  await pool.query("delete from sites where id = $1", [params.siteId]);
  return NextResponse.json({ ok: true });
}
