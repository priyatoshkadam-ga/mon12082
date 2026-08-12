import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";

export async function GET(_req: NextRequest, { params }: { params: { siteId: string } }) {
  const healthRes = await pool.query(
    `select
       vendor,
       event_name,
       count(*) as fire_count,
       count(*) filter (where status = 'ok') as success_count,
       max(created_at) as last_seen
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours'
     group by vendor, event_name
     order by fire_count desc`,
    [params.siteId]
  );

  const health = healthRes.rows.map((r) => {
    const fireCount = Number(r.fire_count);
    const successCount = Number(r.success_count);
    const successRate = fireCount > 0 ? successCount / fireCount : 1;
    return {
      vendor: r.vendor,
      event_name: r.event_name,
      fire_count: fireCount,
      success_count: successCount,
      success_rate: successRate,
      last_seen: r.last_seen,
      health: successRate >= 0.95 ? "good" : successRate >= 0.8 ? "warn" : "bad"
    };
  });

  // Consent breakdown — only meaningful for vendors we check consent on (ga4, google_ads)
  const consentRes = await pool.query(
    `select
       consent_state->>'analytics_storage' as analytics_storage,
       count(*) as n
     from tag_events
     where site_id = $1
       and created_at >= now() - interval '24 hours'
       and consent_state is not null
       and vendor in ('ga4', 'google_ads')
     group by consent_state->>'analytics_storage'`,
    [params.siteId]
  );

  const consent = { granted: 0, denied: 0, unknown: 0 };
  for (const row of consentRes.rows) {
    if (row.analytics_storage === "granted") consent.granted = Number(row.n);
    else if (row.analytics_storage === "denied") consent.denied = Number(row.n);
    else consent.unknown += Number(row.n);
  }

  // Page-level Core Web Vitals — NOT attributed to a specific tag (that
  // would require correlating resource-timing entries against LCP/INP
  // windows, which isn't built). This is just "what did visitors on this
  // site experience," aggregated.
  const vitalsRes = await pool.query(
    `select
       percentile_cont(0.75) within group (order by lcp_ms) as lcp_p75,
       percentile_cont(0.75) within group (order by cls) as cls_p75,
       percentile_cont(0.75) within group (order by inp_ms) as inp_p75,
       count(*) filter (where lcp_ms is not null) as sample_count
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours'`,
    [params.siteId]
  );
  const v = vitalsRes.rows[0];
  const vitals = {
    lcp_p75: v.lcp_p75 !== null ? Math.round(Number(v.lcp_p75)) : null,
    cls_p75: v.cls_p75 !== null ? Number(v.cls_p75).toFixed(3) : null,
    inp_p75: v.inp_p75 !== null ? Math.round(Number(v.inp_p75)) : null,
    sample_count: Number(v.sample_count)
  };

  // Real, measured per-vendor script load time — see monitor.js for why this
  // is a directly-measured metric, not a cross-site LCP-impact estimate.
  const scriptTimingsRes = await pool.query(
    `select
       vendor,
       round(avg(duration_ms))::int as avg_ms,
       round(percentile_cont(0.75) within group (order by duration_ms))::int as p75_ms,
       count(*) as sample_count
     from script_timings
     where site_id = $1 and created_at >= now() - interval '24 hours'
     group by vendor
     order by avg_ms desc`,
    [params.siteId]
  );
  const scriptTimings = scriptTimingsRes.rows.map((r) => ({
    vendor: r.vendor,
    avg_ms: Number(r.avg_ms),
    p75_ms: Number(r.p75_ms),
    sample_count: Number(r.sample_count)
  }));

  // Distinct session count in the last 24h — an ephemeral, non-persistent
  // per-pageview ID (see monitor.js), so this approximates unique visits,
  // not a persistent cross-visit user count.
  const dauRes = await pool.query(
    `select count(distinct session_hash) as dau
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours' and session_hash is not null`,
    [params.siteId]
  );
  const dau = Number(dauRes.rows[0].dau);

  // Top UTM sources/campaigns in the last 24h
  const utmRes = await pool.query(
    `select utm_source, utm_medium, utm_campaign, count(*) as sessions
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours' and utm_source is not null
     group by utm_source, utm_medium, utm_campaign
     order by sessions desc
     limit 10`,
    [params.siteId]
  );
  const topUtm = utmRes.rows.map((r) => ({
    source: r.utm_source,
    medium: r.utm_medium,
    campaign: r.utm_campaign,
    sessions: Number(r.sessions)
  }));

  // Events likely blocked by a visitor's own ad blocker or browser privacy
  // tool. Shown per-vendor plus an overall rate, since some ad-blocker loss
  // is normal and the useful question is usually "is this rate climbing,"
  // not any single instance.
  const adBlockedRes = await pool.query(
    `select vendor, count(*) as blocked_count
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours'
       and failure_reason = 'likely_blocked_by_adblocker'
     group by vendor
     order by blocked_count desc`,
    [params.siteId]
  );
  const totalRes = await pool.query(
    `select count(*) as total from tag_events where site_id = $1 and created_at >= now() - interval '24 hours'`,
    [params.siteId]
  );
  const totalEvents = Number(totalRes.rows[0].total);
  const totalBlocked = adBlockedRes.rows.reduce((sum, r) => sum + Number(r.blocked_count), 0);
  const adBlocked = {
    by_vendor: adBlockedRes.rows.map((r) => ({ vendor: r.vendor, count: Number(r.blocked_count) })),
    total_blocked: totalBlocked,
    total_events: totalEvents,
    rate: totalEvents > 0 ? totalBlocked / totalEvents : 0
  };

  return NextResponse.json({ health, consent, vitals, scriptTimings, dau, topUtm, adBlocked });
}
