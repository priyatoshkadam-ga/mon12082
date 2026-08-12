const { createServer } = require("http");
const next = require("next");
const cron = require("node-cron");
const jobs = require("./jobs");
const synthetic = require("./synthetic");

const dev = process.env.NODE_ENV !== "production";
const port = process.env.PORT || 3000;
const app = next({ dev });
const handle = app.getRequestHandler();

app.prepare().then(() => {
  createServer((req, res) => handle(req, res)).listen(port, () => {
    console.log(`> GA4FIX ready on port ${port}`);

    cron.schedule("*/5 * * * *", () => {
      jobs.runAnomalyDetectionForAllSites().catch((err) => console.error("[cron] anomaly detection failed", err));
    });

    cron.schedule("* * * * *", () => {
      jobs.runGtmSnapshotForAllSites().catch((err) => console.error("[cron] gtm snapshot failed", err));
    });

    cron.schedule("0 3 * * *", () => {
      jobs.recomputeBaselines().catch((err) => console.error("[cron] baseline recompute failed", err));
    });

    cron.schedule("*/30 * * * *", () => {
      jobs.recomputeEventRegistryAndCheckMissing().catch((err) => console.error("[cron] event registry check failed", err));
    });

    // Off by default — deliberately. Playwright needs a real headless
    // browser binary (a separate build step, `npx playwright install`) and
    // meaningfully more RAM than everything else in this app; on a fresh
    // deploy with neither of those set up, this used to crash the cron job
    // every 10 minutes with no way to turn it off short of editing code.
    // Set ENABLE_SYNTHETIC_CHECKS=true once the build command actually
    // installs the browser and the instance has enough RAM (see README).
    const syntheticEnabled = process.env.ENABLE_SYNTHETIC_CHECKS === "true";
    if (syntheticEnabled) {
      cron.schedule("*/10 * * * *", () => {
        synthetic.runSyntheticChecks().catch((err) => console.error("[cron] synthetic check failed", err));
      });
    }

    console.log(
      "[ga4fix] background jobs scheduled (anomaly:5m, gtm-diff:60s, baseline:nightly, registry:30m" +
        (syntheticEnabled ? ", synthetic:10m)" : ") — synthetic checks OFF (set ENABLE_SYNTHETIC_CHECKS=true to enable)")
    );
  });
});
