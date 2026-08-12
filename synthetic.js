// Plain CommonJS, loaded only by server.js — same reasoning as jobs.js:
// keeps this out of Next.js's webpack/edge bundling entirely.
//
// IMPORTANT — infrastructure note, not just a comment: Playwright launches
// a real headless Chromium. That needs meaningfully more RAM than the rest
// of this app. Render's Free/Starter tiers (512MB) are genuinely too small
// to run this reliably — expect OOM kills or silent failures. This needs
// at least a Standard instance (2GB) to behave predictably. Test manually
// (see runSyntheticChecks below can be called directly) before trusting it
// in production on whatever plan you're on.
const { chromium } = require("playwright");
const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: (process.env.DATABASE_URL || "").includes("localhost") ? undefined : { rejectUnauthorized: false }
});

// Same vendor patterns as public/monitor.js and jobs.js — kept in sync by
// hand since this runs in Node, not the browser, so it can't literally
// import the browser script.
const VENDOR_PATTERNS = [
  { vendor: "ga4", test: /google-analytics\.com\/g\/collect|analytics\.google\.com\/g\/collect/ },
  { vendor: "google_ads", test: /googleadservices\.com|googlesyndication\.com/ },
  { vendor: "meta", test: /facebook\.com\/tr/ },
  { vendor: "tiktok", test: /analytics\.tiktok\.com/ },
  { vendor: "linkedin", test: /px\.ads\.linkedin\.com/ },
  { vendor: "pinterest", test: /ct\.pinterest\.com/ },
  { vendor: "snapchat", test: /tr\.snapchat\.com/ },
  { vendor: "bing", test: /bat\.bing\.com/ },
  { vendor: "criteo", test: /criteo\.com/ },
  { vendor: "hotjar", test: /hotjar\.com/ },
  { vendor: "hubspot", test: /hs-analytics\.net|hubspot\.com/ },
  { vendor: "mixpanel", test: /api\.mixpanel\.com/ },
  { vendor: "amplitude", test: /api\.amplitude\.com/ },
  { vendor: "heap", test: /heapanalytics\.com/ },
  { vendor: "fullstory", test: /fullstory\.com/ },
  { vendor: "klaviyo", test: /klaviyo\.com/ },
  { vendor: "braze", test: /braze\.com|appboy\.com/ },
  { vendor: "segment", test: /api\.segment\.io/ },
  { vendor: "clarity", test: /clarity\.ms/ },
  { vendor: "reddit", test: /alb\.reddit\.com|pixel\.redditmedia\.com/ }
];

function vendorForUrl(url) {
  for (const p of VENDOR_PATTERNS) if (p.test.test(url)) return p.vendor;
  if (/\/(g|mp)\/collect(\?|$)/.test(url) && /[?&]tid=(G|UA)-/i.test(url)) return "ga4";
  return null;
}

async function raiseAlert(alert) {
  const dedup_key = `${alert.site_id}:${alert.vendor}:${alert.event_name || "*"}:${alert.rule_type}`;
  const recent = await pool.query(
    `select id from alerts where dedup_key = $1 and created_at >= now() - interval '15 minutes' limit 1`,
    [dedup_key]
  );
  if (recent.rows.length > 0) return;

  await pool.query(
    `insert into alerts (site_id, vendor, event_name, severity, rule_type, message, dedup_key)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [alert.site_id, alert.vendor, alert.event_name || null, alert.severity, alert.rule_type, alert.message, dedup_key]
  );

  if (process.env.SLACK_WEBHOOK_URL) {
    const siteRes = await pool.query("select domain from sites where id = $1", [alert.site_id]);
    const domain = siteRes.rows[0] ? siteRes.rows[0].domain : "your site";
    fetch(process.env.SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `SYNTHETIC CHECK — ${alert.severity.toUpperCase()}: ${alert.message} (${domain})` })
    }).catch(() => {});
  }
}

async function checkOneSite(browser, site) {
  const url = site.synthetic_url || `https://${site.domain.replace(/^https?:\/\//, "")}`;
  const context = await browser.newContext();
  const page = await context.newPage();
  const seenVendors = new Set();

  page.on("request", (req) => {
    const vendor = vendorForUrl(req.url());
    if (vendor) seenVendors.add(vendor);
  });

  try {
    await page.goto(url, { waitUntil: "networkidle", timeout: 20000 });

    // Best-effort: try to accept a consent banner, since consent-gated tags
    // (GA4, Ads, Meta) will never fire for a bot that never interacts with
    // one. Tested against a real site during development: this does NOT
    // catch every CMP — some sites use custom banners these selectors won't
    // match, and this exact limitation is why the missing-vendor alert
    // below is a warning, not a critical, and says so explicitly.
    const consentSelectors = [
      "#onetrust-accept-btn-handler",
      "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
      "button:has-text(\"Accept All\")",
      "button:has-text(\"Accept all\")",
      "button:has-text(\"Accept\")",
      "button:has-text(\"I agree\")",
      "button:has-text(\"Allow all\")"
    ];
    for (const sel of consentSelectors) {
      try {
        const el = page.locator(sel).first();
        if ((await el.count()) > 0 && (await el.isVisible({ timeout: 500 }))) {
          await el.click({ timeout: 1000 });
          break;
        }
      } catch (e) {}
    }

    await page.waitForTimeout(3000); // let any delayed/async tags catch up
  } catch (e) {
    // page failed to load at all — this itself is worth a critical alert,
    // distinct from "a specific tag didn't fire"
    await raiseAlert({
      site_id: site.id,
      vendor: "synthetic",
      event_name: "page_load",
      rule_type: "synthetic_page_load_failed",
      severity: "critical",
      message: `Automated check could not load ${url} at all (${e.message}). This means the page itself may be down, not just a tracking tag.`
    });
    await context.close();
    return;
  }

  for (const vendor of seenVendors) {
    await pool.query(
      `insert into tag_events (site_id, vendor, event_name, status, page_path, is_synthetic)
       values ($1,$2,'page_view','ok',$3,true)`,
      [site.id, vendor, new URL(url).pathname]
    ).catch(() => {});
  }

  // Compare against what real-user traffic normally shows on this site.
  // A vendor missing here — on a clean browser, no ad blocker, no real-user
  // variability — is a much stronger signal than a single real user missing
  // it, since this environment has none of the usual confounders.
  const baselineRes = await pool.query(
    `select vendor, count(distinct date_trunc('hour', created_at)) as hours_seen
     from tag_events
     where site_id = $1 and created_at >= now() - interval '24 hours' and is_synthetic = false
     group by vendor
     having count(distinct date_trunc('hour', created_at)) >= 12`, // present in at least half the hours of the day
    [site.id]
  );
  const CONSENT_GATED_VENDORS = new Set(["ga4", "google_ads", "meta", "tiktok", "linkedin"]);
  for (const row of baselineRes.rows) {
    if (!seenVendors.has(row.vendor)) {
      const isConsentGated = CONSENT_GATED_VENDORS.has(row.vendor);
      await raiseAlert({
        site_id: site.id,
        vendor: row.vendor,
        event_name: "synthetic_check",
        rule_type: "synthetic_vendor_missing",
        severity: isConsentGated ? "warning" : "critical",
        message: isConsentGated
          ? `Our automated check visited ${url} and "${row.vendor}" did not fire, even though it normally fires consistently. This could be a real break, or it could be that our check couldn't click through this site's specific consent banner (tested and confirmed: this doesn't work on every site) — treat this as a prompt to verify manually, not a confirmed failure.`
          : `Our automated check just visited ${url} in a clean browser and "${row.vendor}" did not fire at all, even though it normally fires consistently on this site. Since this check has no ad blocker and no real-user variability, this is a strong signal something is actually broken, not just ad-blocker noise.`
      });
    }
  }

  await context.close();
}

async function runSyntheticChecks() {
  const sitesRes = await pool.query("select * from sites where status = 'active'");
  if (sitesRes.rows.length === 0) return { checked: 0 };

  const browser = await chromium.launch({ headless: true });
  let checked = 0;
  try {
    for (const site of sitesRes.rows) {
      await checkOneSite(browser, site).catch((err) => console.error("[synthetic]", site.domain, err.message));
      checked++;
    }
  } finally {
    await browser.close();
  }
  return { checked };
}

module.exports = { runSyntheticChecks };
