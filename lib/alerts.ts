import { Resend } from "resend";
import { pool } from "./db";
import { publishEvent } from "./events";

export type NewAlert = {
  site_id: string;
  vendor: string;
  event_name?: string;
  severity: "critical" | "warning" | "info";
  rule_type: string;
  message: string;
  probable_cause?: string;
  revenue_at_risk?: number;
};

const FLOOD_GUARD_WINDOW_MINUTES = 15;

/**
 * Raises an alert unless an identical one (same site+vendor+event+rule) fired
 * within the flood-guard window — stops a flapping tag from paging every few
 * seconds.
 */
export async function raiseAlert(alert: NewAlert) {
  const dedup_key = `${alert.site_id}:${alert.vendor}:${alert.event_name ?? "*"}:${alert.rule_type}`;

  const recent = await pool.query(
    `select id from alerts where dedup_key = $1 and created_at >= now() - interval '${FLOOD_GUARD_WINDOW_MINUTES} minutes' limit 1`,
    [dedup_key]
  );
  if (recent.rows.length > 0) return { deduped: true };

  const inserted = await pool.query(
    `insert into alerts (site_id, vendor, event_name, severity, rule_type, message, probable_cause, revenue_at_risk, dedup_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [
      alert.site_id,
      alert.vendor,
      alert.event_name ?? null,
      alert.severity,
      alert.rule_type,
      alert.message,
      alert.probable_cause ?? null,
      alert.revenue_at_risk ?? null,
      dedup_key
    ]
  );

  const row = inserted.rows[0];
  publishEvent("alert", row);
  await dispatch(alert);
  return { deduped: false, alert: row };
}

async function dispatch(alert: NewAlert) {
  const siteRes = await pool.query("select domain from sites where id = $1", [alert.site_id]);
  const domain = siteRes.rows[0]?.domain ?? "your site";
  const text = formatMessage(alert, domain);

  if (process.env.SLACK_WEBHOOK_URL) await sendSlack(process.env.SLACK_WEBHOOK_URL, text);
  if (process.env.ALERT_EMAIL_TO && process.env.RESEND_API_KEY) {
    await sendEmail(process.env.ALERT_EMAIL_TO, alert, text);
  }
}

function formatMessage(alert: NewAlert, domain: string) {
  const prefix = alert.severity === "critical" ? "CRITICAL" : alert.severity.toUpperCase();
  const revenue = alert.revenue_at_risk
    ? ` Revenue at risk: ${alert.revenue_at_risk.toLocaleString(undefined, { style: "currency", currency: "USD" })}.`
    : "";
  const cause = alert.probable_cause ? `\nProbable cause: ${alert.probable_cause}` : "";
  return `${prefix}: ${alert.vendor} ${alert.event_name ?? ""} — ${alert.message} on ${domain}.${revenue}${cause}`;
}

async function sendSlack(webhookUrl: string, text: string) {
  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text })
    });
  } catch {
    // best-effort — a failed delivery must never break ingestion
  }
}

async function sendEmail(to: string, alert: NewAlert, text: string) {
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: process.env.ALERTS_FROM_EMAIL ?? "alerts@checkpoint.dev",
      to,
      subject: `[Checkpoint] ${alert.vendor} ${alert.event_name ?? ""} — ${alert.rule_type}`,
      text
    });
  } catch {
    // best-effort
  }
}
