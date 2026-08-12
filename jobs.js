// Plain Node/CommonJS — intentionally NOT imported by any Next.js route or
// page, so webpack never touches it and the edge-runtime bundling problem
// (pg/node-cron need real Node built-ins) never comes up. Loaded only by
// server.js, which runs as a normal `node` process outside the Next build.
const { Pool } = require("pg");
const { getFriendlyTagNames } = require("./gtmApi");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: (process.env.DATABASE_URL || "").includes("localhost") ? undefined : { rejectUnauthorized: false }
});

function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}
function stddev(xs, avg) {
  if (xs.length < 2) return 0;
  const variance = xs.reduce((a, x) => a + (x - avg) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(variance);
}

async function findRecentGtmCause(siteId, lookbackMinutes) {
  lookbackMinutes = lookbackMinutes || 120;
  const res = await pool.query(
    `select * from gtm_changes where site_id = $1 and detected_at >= now() - interval '${lookbackMinutes} minutes' order by detected_at desc limit 1`,
    [siteId]
  );
  if (res.rows.length === 0) return null;
  const c = res.rows[0];
  const minutesAgo = Math.round((Date.now() - new Date(c.detected_at).getTime()) / 60000);
  return `GTM container ${c.change_type.replace("_", " ")} — "${c.entity_name}" — ${minutesAgo}m ago`;
}

async function raiseAlert(alert) {
  const dedup_key = `${alert.site_id}:${alert.vendor}:${alert.event_name || "*"}:${alert.rule_type}`;
  const recent = await pool.query(
    `select id from alerts where dedup_key = $1 and created_at >= now() - interval '15 minutes' limit 1`,
    [dedup_key]
  );
  if (recent.rows.length > 0) return { deduped: true };

  const inserted = await pool.query(
    `insert into alerts (site_id, vendor, event_name, severity, rule_type, message, probable_cause, revenue_at_risk, dedup_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [
      alert.site_id,
      alert.vendor,
      alert.event_name || null,
      alert.severity,
      alert.rule_type,
      alert.message,
      alert.probable_cause || null,
      alert.revenue_at_risk || null,
      dedup_key
    ]
  );

  const siteRes = await pool.query("select domain from sites where id = $1", [alert.site_id]);
  const domain = siteRes.rows[0] ? siteRes.rows[0].domain : "your site";
  const text = formatMessage(alert, domain);
  if (process.env.SLACK_WEBHOOK_URL) {
    fetch(process.env.SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text })
    }).catch(() => {});
  }

  return { deduped: false, alert: inserted.rows[0] };
}

function formatMessage(alert, domain) {
  const prefix = alert.severity === "critical" ? "CRITICAL" : String(alert.severity).toUpperCase();
  const revenue = alert.revenue_at_risk ? ` Revenue at risk: $${alert.revenue_at_risk}.` : "";
  const cause = alert.probable_cause ? `\nProbable cause: ${alert.probable_cause}` : "";
  return `${prefix}: ${alert.vendor} ${alert.event_name || ""} — ${alert.message} on ${domain}.${revenue}${cause}`;
}

async function runAnomalyDetectionForAllSites() {
  const recent = await pool.query(
    `select site_id, vendor, event_name, status from tag_events where created_at >= now() - interval '5 minutes'`
  );
  if (recent.rows.length === 0) return { checked: 0 };

  const grouped = new Map();
  for (const row of recent.rows) {
    const key = `${row.site_id}:${row.vendor}:${row.event_name}`;
    const g = grouped.get(key) || { site_id: row.site_id, vendor: row.vendor, event_name: row.event_name, total: 0, ok: 0 };
    g.total += 1;
    if (row.status === "ok") g.ok += 1;
    grouped.set(key, g);
  }

  const now = new Date();
  const dow = now.getUTCDay();
  const hour = now.getUTCHours();
  let checked = 0;

  for (const g of grouped.values()) {
    checked += 1;
    const baselineRes = await pool.query(
      `select * from tag_baselines where site_id=$1 and vendor=$2 and event_name=$3 and day_of_week=$4 and hour_of_day=$5`,
      [g.site_id, g.vendor, g.event_name, dow, hour]
    );
    const baseline = baselineRes.rows[0];
    if (!baseline || Number(baseline.avg_fire_count) < 3) continue;

    const currentRate = g.ok / g.total;
    const rateDrop = Number(baseline.avg_success_rate) - currentRate;
    const sd = Number(baseline.stddev_fire_count);
    const volumeZ = sd > 0 ? (g.total - Number(baseline.avg_fire_count)) / sd : 0;

    if (rateDrop > 0.25) {
      await raiseAlert({
        site_id: g.site_id,
        vendor: g.vendor,
        event_name: g.event_name,
        rule_type: "fail_rate_spike",
        severity: "critical",
        message: `The "${g.event_name}" tag is failing much more than usual right now — only ${(currentRate * 100).toFixed(0)}% are succeeding, compared to its normal ${(Number(baseline.avg_success_rate) * 100).toFixed(0)}%.`,
        probable_cause: await findRecentGtmCause(g.site_id)
      });
    } else if (volumeZ < -2) {
      await raiseAlert({
        site_id: g.site_id,
        vendor: g.vendor,
        event_name: g.event_name,
        rule_type: "volume_drift",
        severity: "warning",
        message: `The "${g.event_name}" tag is firing far less often than it normally does at this time of day. It may have quietly stopped working for some visitors.`,
        probable_cause: await findRecentGtmCause(g.site_id)
      });
    } else if (volumeZ > 3 && g.total > Number(baseline.avg_fire_count) * 1.5) {
      // Traffic peak — informational, not necessarily a problem, but worth
      // surfacing since a real traffic spike (or a runaway loop firing the
      // same tag repeatedly) both look the same from here.
      await raiseAlert({
        site_id: g.site_id,
        vendor: g.vendor,
        event_name: g.event_name,
        rule_type: "traffic_peak",
        severity: "info",
        message: `The "${g.event_name}" tag is firing much more than usual right now (${g.total} times in 5 minutes, vs a normal ${Math.round(Number(baseline.avg_fire_count))}). Could be a real traffic spike — or a tag firing in a loop, worth a quick check if it wasn't expected.`
      });
    }
  }

  return { checked };
}

async function recomputeBaselines() {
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

    const perDay = new Map();
    for (const e of events) {
      const d = new Date(e.created_at);
      const dow = d.getUTCDay();
      const hour = d.getUTCHours();
      const day = d.toISOString().slice(0, 10);
      const key = `${e.vendor}:${e.event_name}:${dow}:${hour}:${day}`;
      const row = perDay.get(key) || { vendor: e.vendor, event_name: e.event_name, dow, hour, total: 0, ok: 0 };
      row.total += 1;
      if (e.status === "ok") row.ok += 1;
      perDay.set(key, row);
    }

    const buckets = new Map();
    for (const row of perDay.values()) {
      const key = `${row.vendor}:${row.event_name}:${row.dow}:${row.hour}`;
      const b = buckets.get(key) || { vendor: row.vendor, event_name: row.event_name, dow: row.dow, hour: row.hour, counts: [], okRates: [] };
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

// Recomputes avg_daily_hits per (site, vendor, event) from the last 7 days,
// then checks: was this genuinely active (averaging at least a handful of
// fires per day) but has gone completely silent for 48+ hours? This is
// deliberately separate from the 5-min anomaly check above — that one needs
// an established same-hour baseline and reacts fast; this one catches a
// slow, quiet death over days, which the 5-min check's hour-bucket baseline
// can miss if the baseline itself was already computed from the decaying
// period.
const MISSING_EVENT_MIN_DAILY_HITS = 3; // "was this meaningfully active" floor

async function recomputeEventRegistryAndCheckMissing() {
  const sitesRes = await pool.query("select id from sites where status = 'active'");
  let checkedSites = 0;

  for (const site of sitesRes.rows) {
    checkedSites++;
    const statsRes = await pool.query(
      `select vendor, event_name, count(*) / 7.0 as avg_daily_hits
       from tag_events
       where site_id = $1 and created_at >= now() - interval '7 days' and status = 'ok'
       group by vendor, event_name`,
      [site.id]
    );
    for (const row of statsRes.rows) {
      await pool.query(
        `update event_registry set avg_daily_hits = $1 where site_id = $2 and vendor = $3 and event_name = $4`,
        [Number(row.avg_daily_hits), site.id, row.vendor, row.event_name]
      );
    }

    const missingRes = await pool.query(
      `select vendor, event_name, avg_daily_hits, last_seen_at
       from event_registry
       where site_id = $1
         and avg_daily_hits >= $2
         and last_seen_at < now() - interval '48 hours'`,
      [site.id, MISSING_EVENT_MIN_DAILY_HITS]
    );
    for (const row of missingRes.rows) {
      const hoursSilent = Math.round((Date.now() - new Date(row.last_seen_at).getTime()) / 3600000);
      await raiseAlert({
        site_id: site.id,
        vendor: row.vendor,
        event_name: row.event_name,
        rule_type: "event_gone_silent",
        severity: "critical",
        message: `"${row.vendor} · ${row.event_name}" used to fire about ${Math.round(row.avg_daily_hits)} times a day, but hasn't fired at all in ${hoursSilent} hours. This has been silent long enough that it's very unlikely to be normal traffic variation.`
      });
    }
  }

  return { sites: checkedSites };
}

// Extracts the "resource" object from gtm.js by counting braces (respecting
// string literals) to find its true matching close, instead of a regex
// boundary guess. The regex approach previously failed silently on every
// real container — confirmed by testing directly — because "resource" is a
// large nested structure and a lazy regex can't reliably find its true end.
function extractBalancedObject(text, key) {
  const marker = `"${key}":`;
  const start = text.indexOf(marker);
  if (start === -1) return null;
  let i = text.indexOf("{", start);
  if (i === -1) return null;
  const objStart = i;
  let depth = 0;
  let inString = false;
  let escapeNext = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (escapeNext) { escapeNext = false; continue; }
    if (ch === "\\") { escapeNext = true; continue; }
    if (ch === "\"") { inString = !inString; continue; }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(objStart, i + 1);
    }
  }
  return null;
}

async function fetchPublicContainer(gtmContainerId) {
  try {
    const res = await fetch(`https://www.googletagmanager.com/gtm.js?id=${gtmContainerId}`);
    if (!res.ok) return null;
    const body = await res.text();
    const jsonStr = extractBalancedObject(body, "resource");
    if (!jsonStr) return null;
    return JSON.parse(jsonStr);
  } catch (e) {
    return null;
  }
}

// Real GTM tag entries in the public container have NO human-readable name
// field — only a numeric tag_id and an internal "function" type string
// (e.g. "__gaawe" for a GA4 Event tag, "__googtag" for the Google tag
// config). This is a real limitation: alerts can identify WHICH tag by
// number and type, not by the friendly name you gave it in the GTM UI.
// Getting friendly names would require the real GTM Admin API with OAuth,
// not this public export.
function indexById(tags) {
  const out = {};
  for (const t of tags || []) out[t.tag_id] = t;
  return out;
}

const FRIENDLY_TAG_TYPES = {
  gaawe: "GA4 event tag",
  googtag: "Google tag configuration",
  html: "Custom HTML tag",
  gclidw: "Conversion Linker",
  cl: "click listener (built into GTM)",
  lcl: "link-click listener (built into GTM)",
  paused: "paused tag"
};

function labelFor(tag) {
  const rawType = (tag && tag.function) ? tag.function.replace(/^__/, "") : "unknown";
  const friendly = FRIENDLY_TAG_TYPES[rawType] || rawType;
  const id = tag ? tag.tag_id : "?";
  return `Tag #${id} (${friendly})`;
}

// Compare only the tag's actual meaningful configuration — its function
// (tag type) and vtp_* ("visible template parameters," i.e. its real
// settings) — not the whole raw object. The full object includes shared
// bookkeeping fields (metadata, priority/ordering info) that can shift for
// every tag in the container on any publish, even when only one tag's
// settings actually changed. Comparing the whole object was flagging all 20
// tags as "modified" when only one was genuinely edited.
function meaningfulSignature(tag) {
  if (!tag) return null;
  const sig = { function: tag.function };
  for (const key of Object.keys(tag).sort()) {
    if (key.indexOf("vtp_") === 0) sig[key] = tag[key];
  }
  return JSON.stringify(sig);
}

function diffContainers(prev, next) {
  const changes = [];
  const prevTags = indexById(prev && prev.tags);
  const nextTags = indexById(next && next.tags);

  for (const id of Object.keys(nextTags)) {
    if (!prevTags[id]) {
      changes.push({ change_type: "tag_added", entity_name: labelFor(nextTags[id]), detail: nextTags[id] });
    } else if (meaningfulSignature(prevTags[id]) !== meaningfulSignature(nextTags[id])) {
      changes.push({ change_type: "tag_modified", entity_name: labelFor(nextTags[id]), detail: { before: prevTags[id], after: nextTags[id] } });
    }
  }
  for (const id of Object.keys(prevTags)) {
    if (!nextTags[id]) changes.push({ change_type: "tag_removed", entity_name: labelFor(prevTags[id]), detail: prevTags[id] });
  }
  return changes;
}

// Real GA4 setups vary in where the measurement ID actually lives:
// sometimes a dedicated config tag (function "__googtag"), sometimes as
// vtp_measurementIdOverride directly on each GA4 event tag (function
// "__gaawe") with no separate config tag at all — confirmed by inspecting
// a real live container during development, which uses the second pattern.
// A paused tag's function becomes "__paused", but its original type is
// preserved in vtp_originalTagType — also confirmed against real data.
async function checkGa4ConfigTags(siteId, containerJson) {
  const tags = containerJson.tags || [];
  const configTags = tags.filter((t) => t.function === "__googtag" || t.vtp_originalTagType === "googtag");
  const measurementIds = new Set();
  for (const t of configTags) if (t.vtp_tagId) measurementIds.add(t.vtp_tagId);
  for (const t of tags) {
    if (t.function === "__gaawe" && typeof t.vtp_measurementIdOverride === "string") {
      measurementIds.add(t.vtp_measurementIdOverride);
    }
    // Note: many real containers reference the measurement ID through a GTM
    // variable instead of a literal string — it shows up here as something
    // like ["macro", 8], not a usable ID. Resolving that means walking the
    // macros array to find what the variable actually evaluates to, which
    // isn't built yet. This check only catches literal, hardcoded IDs.
  }

  const activeConfigTags = configTags.filter((t) => t.function !== "__paused");
  if (activeConfigTags.length > 1) {
    await raiseAlert({
      site_id: siteId,
      vendor: "gtm",
      event_name: "ga4_config",
      rule_type: "duplicate_ga4_config",
      severity: "warning",
      message: `This GTM container has ${activeConfigTags.length} separate active GA4 configuration tags. Having more than one usually means duplicate/double-counted GA4 hits on every pageview, not intentional redundancy.`
    });
  }

  if (measurementIds.size > 1) {
    await raiseAlert({
      site_id: siteId,
      vendor: "gtm",
      event_name: "ga4_config",
      rule_type: "ga4_measurement_id_inconsistent",
      severity: "warning",
      message: `Different tags in this GTM container point to different GA4 measurement IDs (${Array.from(measurementIds).join(", ")}). Some events may be landing in a different GA4 property than the rest.`
    });
  }

  if (measurementIds.size >= 1) {
    const siteRes = await pool.query("select ga4_measurement_id from sites where id = $1", [siteId]);
    const configured = siteRes.rows[0] && siteRes.rows[0].ga4_measurement_id;
    if (configured && !measurementIds.has(configured)) {
      await raiseAlert({
        site_id: siteId,
        vendor: "gtm",
        event_name: "ga4_config",
        rule_type: "ga4_measurement_id_drift",
        severity: "critical",
        message: `The GA4 measurement ID(s) actually firing from this container (${Array.from(measurementIds).join(", ")}) don't include what's set up in GA4FIX for this site (${configured}). Either GA4FIX's site setting is stale, or someone pointed this container at a different GA4 property.`
      });
    }
  }
}

async function snapshotAndDiffGtm(siteId, gtmContainerId) {
  const containerJson = await fetchPublicContainer(gtmContainerId);
  if (!containerJson) return;

  await checkGa4ConfigTags(siteId, containerJson);

  const prevRes = await pool.query("select * from gtm_snapshots where site_id = $1 order by fetched_at desc limit 1", [siteId]);
  const previous = prevRes.rows[0];

  await pool.query("insert into gtm_snapshots (site_id, container_json, container_version) values ($1,$2,$3)", [
    siteId,
    containerJson,
    containerJson.version || null
  ]);

  if (!previous) return;

  const changes = diffContainers(previous.container_json, containerJson);
  if (changes.length === 0) return;

  // Best-effort — returns null if this site never connected GTM OAuth, or
  // the lookup fails for any reason. Every change still gets its numeric
  // label either way; this only improves the message text when available.
  const friendlyNames = await getFriendlyTagNames(siteId);

  for (const c of changes) {
    await pool.query(
      "insert into gtm_changes (site_id, change_type, entity_name, detail, container_version) values ($1,$2,$3,$4,$5)",
      [siteId, c.change_type, c.entity_name, c.detail, containerJson.version || null]
    );

    // Standalone change alert — fires just because the container changed,
    // with no dependency on any tag actually failing. Previously, a paused
    // or removed tag only ever became visible as the "probable cause" on
    // some other alert, so pausing a tag with no immediate downstream
    // breakage produced silence. This closes that gap directly.
    const changeLabel =
      c.change_type === "tag_added" ? "added" :
      c.change_type === "tag_removed" ? "removed or paused" :
      "modified";
    const friendlyName = friendlyNames && c.detail && c.detail.tag_id !== undefined
      ? friendlyNames[c.detail.tag_id]
      : (friendlyNames && c.detail && c.detail.after && friendlyNames[c.detail.after.tag_id]);
    const nameForMessage = friendlyName ? `"${friendlyName}"` : "a tag";
    await raiseAlert({
      site_id: siteId,
      vendor: "gtm",
      event_name: c.entity_name, // included so the dedup key distinguishes different tags changing in the same window
      rule_type: "gtm_change_" + c.change_type,
      severity: c.change_type === "tag_removed" ? "warning" : "info",
      message: `${nameForMessage} in your Google Tag Manager container was just ${changeLabel}. Check your GTM workspace to see exactly which one and confirm it was intentional.`
    });
  }
}

async function runGtmSnapshotForAllSites() {
  const res = await pool.query("select id, gtm_container_id from sites where status = 'active' and gtm_container_id is not null");
  for (const site of res.rows) {
    await snapshotAndDiffGtm(site.id, site.gtm_container_id).catch(() => {});
  }
  return { processed: res.rows.length };
}

module.exports = { runAnomalyDetectionForAllSites, recomputeBaselines, runGtmSnapshotForAllSites, recomputeEventRegistryAndCheckMissing };
