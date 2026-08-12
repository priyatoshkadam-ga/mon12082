import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";

export async function GET(_req: NextRequest, { params }: { params: { siteId: string } }) {
  // Hourly buckets, last 24h — event volume + success rate over time
  const seriesRes = await pool.query(
    `select
       date_trunc('hour', created_at) as bucket,
       count(*) as total,
       count(*) filter (where status = 'ok') as success
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours'
     group by bucket
     order by bucket asc`,
    [params.siteId]
  );
  const series = seriesRes.rows.map((r) => ({
    time: new Date(r.bucket).toISOString(),
    total: Number(r.total),
    success: Number(r.success),
    success_rate: Number(r.total) > 0 ? Math.round((Number(r.success) / Number(r.total)) * 1000) / 10 : null
  }));

  // Duplicate-event alerts, last 24h
  const dupRes = await pool.query(
    `select vendor, event_name, rule_type, message, created_at
     from alerts
     where site_id = $1 and created_at >= now() - interval '24 hours'
       and rule_type in ('duplicate_transaction', 'duplicate_item_event', 'duplicate_firing')
     order by created_at desc
     limit 50`,
    [params.siteId]
  );

  // Consent coverage — what fraction of GA4/Google Ads requests carried a
  // Consent Mode signal at all, vs none whatsoever
  const consentCoverageRes = await pool.query(
    `select
       count(*) as total,
       count(*) filter (where (consent_state->>'request_consent_present')::boolean = true) as present,
       count(*) filter (where (consent_state->>'request_consent_present')::boolean = false) as absent
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours'
       and vendor in ('ga4', 'google_ads') and status = 'ok'`,
    [params.siteId]
  );
  const cc = consentCoverageRes.rows[0];
  const consentCoverage = {
    total: Number(cc.total),
    present: Number(cc.present),
    absent: Number(cc.absent)
  };

  return NextResponse.json({
    series,
    duplicates: dupRes.rows,
    consentCoverage
  });
}
