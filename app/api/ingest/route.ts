import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { runInstantChecks } from "@/lib/detection";
import { publishEvent } from "@/lib/events";
import { raiseAlert } from "@/lib/alerts";
import { IngestPayload } from "@/lib/types";

export const runtime = "nodejs";

const PII_PATTERNS = [/[\w.+-]+@[\w-]+\.[\w.-]+/g, /\b\d{10,}\b/g];
function scrub(value: string | undefined | null) {
  if (!value) return value ?? null;
  let out = value;
  for (const re of PII_PATTERNS) out = out.replace(re, "[redacted]");
  return out;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type"
    }
  });
}

export async function POST(req: NextRequest) {
  let payload: IngestPayload & { findings?: { finding_type: string; vendor?: string; event_name?: string; page_path?: string }[] };
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const hasEvents = Array.isArray(payload.events) && payload.events.length > 0;
  const hasFindings = Array.isArray(payload.findings) && payload.findings.length > 0;
  if (!payload.api_key || (!hasEvents && !hasFindings)) {
    return NextResponse.json({ error: "api_key and events[] (or findings[]) required" }, { status: 400 });
  }

  const siteRes = await pool.query(
    "select id, domain, status, gtm_container_id from sites where api_key = $1",
    [payload.api_key]
  );
  const site = siteRes.rows[0];
  if (!site) return NextResponse.json({ error: "unknown api_key" }, { status: 401 });
  if (site.status !== "active") return NextResponse.json({ error: "site is paused" }, { status: 403 });

  // Heartbeat — this is what "script detection" status is based on: no
  // heartbeat in 24h means the snippet isn't sending data, for any reason.
  await pool.query("update sites set last_seen_at = now() where id = $1", [site.id]);

  const allowRes = await pool.query("select domain from allowlisted_domains where site_id = $1", [site.id]);
  const allowlist = new Set(allowRes.rows.map((r) => r.domain));

  const events = (payload.events ?? []).slice(0, 200);
  const insertedRows: any[] = [];

  for (const e of events) {
    const result = await pool.query(
      `insert into tag_events
        (site_id, vendor, event_name, status, http_status, latency_ms, revenue_value, currency,
         consent_state, failure_reason, page_path, session_hash, device_class, lcp_ms, cls, inp_ms,
         fcp_ms, ttfb_ms, console_errors, gtm_loaded, utm_source, utm_medium, utm_campaign, utm_term,
         utm_content, referrer_domain, transaction_id, item_id, param_fingerprint, client_created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
       returning *`,
      [
        site.id,
        e.vendor,
        e.event_name,
        e.status,
        e.http_status ?? null,
        e.latency_ms ?? null,
        e.revenue_value ?? null,
        e.currency ?? null,
        e.consent_state ? JSON.stringify(e.consent_state) : null,
        scrub(e.failure_reason),
        scrub(e.page_path),
        e.session_hash ?? null,
        e.device_class ?? null,
        e.lcp_ms ?? null,
        e.cls ?? null,
        e.inp_ms ?? null,
        e.fcp_ms ?? null,
        e.ttfb_ms ?? null,
        e.console_errors ?? 0,
        e.gtm_loaded ?? null,
        scrub(e.utm_source) ?? null,
        scrub(e.utm_medium) ?? null,
        scrub(e.utm_campaign) ?? null,
        scrub(e.utm_term) ?? null,
        scrub(e.utm_content) ?? null,
        e.referrer_domain ?? null,
        e.transaction_id ?? null,
        e.item_id ?? null,
        e.param_fingerprint ?? null,
        e.client_ts ? new Date(e.client_ts) : null
      ]
    );
    insertedRows.push(result.rows[0]);

    if (e.status === "ok") {
      // Upsert into the event registry; a genuinely new INSERT (not an
      // update to an existing row) is exactly what "new event/destination
      // detected" means.
      const registryRes = await pool.query(
        `insert into event_registry (site_id, vendor, event_name)
         values ($1,$2,$3)
         on conflict (site_id, vendor, event_name) do update set last_seen_at = now()
         returning (xmax = 0) as inserted`,
        [site.id, e.vendor, e.event_name]
      ).catch(() => null);

      if (registryRes && registryRes.rows[0]?.inserted) {
        await raiseAlert({
          site_id: site.id,
          vendor: e.vendor,
          event_name: e.event_name,
          rule_type: "new_event_detected",
          severity: "info",
          message: `A tag/event GA4FIX has never seen before just fired for the first time: "${e.vendor} · ${e.event_name}". If this wasn't an intentional new addition, it's worth checking where it came from.`
        }).catch(() => {});
      }
    }

    if (e.script_timings) {
      for (const vendor of Object.keys(e.script_timings)) {
        for (const duration of e.script_timings[vendor]) {
          await pool.query(
            "insert into script_timings (site_id, vendor, duration_ms, page_path) values ($1,$2,$3,$4)",
            [site.id, vendor, Math.round(duration), scrub(e.page_path)]
          ).catch(() => {}); // best-effort — never let a timing-sample insert break ingestion
        }
      }
    }
  }

  for (const f of payload.findings ?? []) {
    await pool.query(
      `insert into script_findings (site_id, finding_type, page_path, severity, evidence)
       values ($1,$2,$3,'medium',$4)`,
      [site.id, f.finding_type, scrub(f.page_path), JSON.stringify({ vendor: f.vendor, event_name: f.event_name })]
    ).catch(() => {});
  }

  for (const row of insertedRows) publishEvent("tag_event", row);

  // Instant checks run inline — sub-2-second alert path. Best-effort.
  // Passing the inserted DB rows (not the raw incoming events) because
  // duplicate-event detection needs each row's own id (to exclude itself
  // when querying for prior matches) and its real created_at.
  await Promise.all(
    insertedRows.map((row) =>
      runInstantChecks(row, {
        site_id: site.id,
        allowlist,
        hasGtmContainer: !!site.gtm_container_id
      }).catch((err) => console.error("[ingest] instant check failed", err))
    )
  );

  return NextResponse.json(
    { ok: true, accepted: insertedRows.length },
    { headers: { "Access-Control-Allow-Origin": "*" } }
  );
}
