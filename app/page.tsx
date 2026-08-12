import { pool } from "@/lib/db";
import DashboardClient from "./DashboardClient";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const sitesRes = await pool.query("select * from sites order by created_at desc");
  const eventsRes = await pool.query("select * from tag_events order by created_at desc limit 50");
  const alertsRes = await pool.query(
    `select a.*, s.domain from alerts a join sites s on s.id = a.site_id order by a.created_at desc limit 10`
  );

  // Cross-site hourly volume + success rate, last 24h — this is what makes
  // the homepage actually show a trend instead of just a live-only log.
  const seriesRes = await pool.query(
    `select
       date_trunc('hour', created_at) as bucket,
       count(*) as total,
       count(*) filter (where status = 'ok') as success
     from tag_events
     where created_at >= now() - interval '24 hours'
     group by bucket
     order by bucket asc`
  );
  const series = seriesRes.rows.map((r) => ({
    time: new Date(r.bucket).toISOString(),
    total: Number(r.total),
    success: Number(r.success),
    success_rate: Number(r.total) > 0 ? Math.round((Number(r.success) / Number(r.total)) * 1000) / 10 : null
  }));

  // Alert severity breakdown, last 24h — a quick "how bad is today" read
  const severityRes = await pool.query(
    `select severity, count(*) as n from alerts where created_at >= now() - interval '24 hours' group by severity`
  );
  const severityCounts = { critical: 0, warning: 0, info: 0 };
  for (const row of severityRes.rows) {
    if (row.severity in severityCounts) (severityCounts as any)[row.severity] = Number(row.n);
  }

  // Per-site 24h success rate, for a quick health indicator next to each
  // site in the table instead of just its raw status string.
  const siteHealthRes = await pool.query(
    `select site_id, count(*) as total, count(*) filter (where status = 'ok') as success
     from tag_events
     where created_at >= now() - interval '24 hours'
     group by site_id`
  );
  const siteHealth: Record<string, number> = {};
  for (const row of siteHealthRes.rows) {
    const total = Number(row.total);
    siteHealth[row.site_id] = total > 0 ? Number(row.success) / total : 1;
  }

  return (
    <DashboardClient
      initialSites={sitesRes.rows}
      initialEvents={eventsRes.rows}
      initialAlerts={alertsRes.rows}
      series={series}
      severityCounts={severityCounts}
      siteHealth={siteHealth}
    />
  );
}
