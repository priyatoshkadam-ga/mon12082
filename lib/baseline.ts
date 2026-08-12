import { pool } from "./db";

export async function recomputeBaselines() {
  const sitesRes = await pool.query("select id from sites where status = 'active'");
  const sites = sitesRes.rows;
  if (sites.length === 0) return { sites: 0 };

  for (const site of sites) {
    const eventsRes = await pool.query(
      `select vendor, event_name, status, created_at from tag_events where site_id = $1 and created_at >= now() - interval '7 days'`,
      [site.id]
    );
    const events = eventsRes.rows;
    if (events.length === 0) continue;

    const perDay = new Map<string, { vendor: string; event_name: string; dow: number; hour: number; total: number; ok: number }>();
    for (const e of events) {
      const d = new Date(e.created_at);
      const dow = d.getUTCDay();
      const hour = d.getUTCHours();
      const day = d.toISOString().slice(0, 10);
      const key = `${e.vendor}:${e.event_name}:${dow}:${hour}:${day}`;
      const row = perDay.get(key) ?? { vendor: e.vendor, event_name: e.event_name, dow, hour, total: 0, ok: 0 };
      row.total += 1;
      if (e.status === "ok") row.ok += 1;
      perDay.set(key, row);
    }

    const buckets = new Map<string, { vendor: string; event_name: string; dow: number; hour: number; counts: number[]; okRates: number[] }>();
    for (const row of perDay.values()) {
      const key = `${row.vendor}:${row.event_name}:${row.dow}:${row.hour}`;
      const b = buckets.get(key) ?? { vendor: row.vendor, event_name: row.event_name, dow: row.dow, hour: row.hour, counts: [], okRates: [] };
      b.counts.push(row.total);
      b.okRates.push(row.total > 0 ? row.ok / row.total : 1);
      buckets.set(key, b);
    }

    for (const b of buckets.values()) {
      const avg = mean(b.counts);
      const sd = stddev(b.counts, avg);
      const avgRate = mean(b.okRates);

      await pool.query(
        `insert into tag_baselines (site_id, vendor, event_name, day_of_week, hour_of_day, avg_fire_count, stddev_fire_count, avg_success_rate, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8, now())
         on conflict (site_id, vendor, event_name, day_of_week, hour_of_day)
         do update set avg_fire_count = $6, stddev_fire_count = $7, avg_success_rate = $8, updated_at = now()`,
        [site.id, b.vendor, b.event_name, b.dow, b.hour, avg, sd, avgRate]
      );
    }
  }

  return { sites: sites.length };
}

function mean(xs: number[]) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}
function stddev(xs: number[], avg: number) {
  if (xs.length < 2) return 0;
  const variance = xs.reduce((a, x) => a + (x - avg) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(variance);
}
