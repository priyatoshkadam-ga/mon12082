/*!
 * GA4FIX monitor — real-user tag observability.
 * Paste in <head>, deliberately NOT via GTM: if GTM itself breaks, this
 * script has to keep running anyway.
 */
(function () {
  "use strict";

  // Preferred path (survives GTM's Custom HTML tag, which rewrites the
  // <script> element on injection and strips any data-* attributes we add —
  // confirmed by inspecting the actual DOM output). The one thing GTM never
  // touches is the src URL itself, so config rides in its query string.
  function getSelfConfig() {
    var scripts = document.getElementsByTagName("script");
    for (var i = 0; i < scripts.length; i++) {
      var s = scripts[i];
      if (s.src && s.src.indexOf("/monitor.js") !== -1) {
        try {
          var u = new URL(s.src);
          var apiKey = u.searchParams.get("apiKey");
          if (apiKey) {
            return {
              apiKey: apiKey,
              ingestUrl: u.searchParams.get("ingestUrl") || u.origin + "/api/ingest",
              gtmContainerId: u.searchParams.get("gtmContainerId") || undefined
            };
          }
        } catch (e) {}
        // also support data-* attributes, in case this is a direct (non-GTM) install
        if (s.getAttribute("data-api-key")) {
          return {
            apiKey: s.getAttribute("data-api-key"),
            ingestUrl: s.getAttribute("data-ingest-url") || undefined,
            gtmContainerId: s.getAttribute("data-gtm-container-id") || undefined
          };
        }
      }
    }
    return null;
  }

  var selfConfig = getSelfConfig();
  if (selfConfig) {
    start(selfConfig);
  } else {
    // Fallback path (direct <head> install, two-script style): config may not
    // be set yet if this script loaded slightly before the second inline
    // block ran. Retry for a few seconds before giving up.
    var attempts = 0;
    var MAX_ATTEMPTS = 40; // 40 * 250ms = 10s
    var waitForConfig = setInterval(function () {
      attempts++;
      if (window.GA4FIX_CONFIG && window.GA4FIX_CONFIG.apiKey) {
        clearInterval(waitForConfig);
        start(window.GA4FIX_CONFIG);
      } else if (attempts >= MAX_ATTEMPTS) {
        clearInterval(waitForConfig);
        console.warn("[ga4fix] no config found (neither data-api-key on the script tag nor GA4FIX_CONFIG appeared) — monitor disabled.");
      }
    }, 250);
    if (window.GA4FIX_CONFIG && window.GA4FIX_CONFIG.apiKey) {
      clearInterval(waitForConfig);
      start(window.GA4FIX_CONFIG);
    }
  }

  function start(CONFIG) {
    // If this script somehow runs more than once on the same page — a GTM
    // tag re-firing, a duplicate tag, a SPA re-render triggering the tag
    // again — every patch below would stack a second time on top of the
    // first: fetch wrapped twice, two setInterval drain loops, two sets of
    // gtag/fbq wrappers. That's the most likely explanation for both the
    // excessive Clarity duplicate-counting and inconsistent GA4 capture
    // seen in testing. This guard makes start() a true no-op after the
    // first call, no matter how many times something tries to invoke it.
    if (window.__ga4fix_started) return;
    window.__ga4fix_started = true;

    var INGEST_URL = CONFIG.ingestUrl || "https://your-app.onrender.com/api/ingest";
    var FLUSH_INTERVAL_MS = 4000;
    var queue = [];
    var consoleErrorCount = 0;

    // ── Ad-blocker presence detection ────────────────────────────────────
    // Browsers deliberately never tell JS *why* a request failed — that's a
    // privacy protection against sites fingerprinting which extensions a
    // visitor runs. So there's no way to get a guaranteed "this exact
    // request was blocked by an ad blocker" signal. What IS reliably
    // detectable across most common blockers (uBlock Origin, AdBlock Plus,
    // Brave's built-in blocker): create an invisible element with classic
    // ad-related class names that public blocklists target with CSS-hiding
    // rules, then check if it got hidden. Well-established technique — not
    // perfect, but honest about what it actually measures.
    var adBlockerDetected = null; // null = not checked yet, true/false once known
    (function detectAdBlocker() {
      function runCheck() {
        try {
          var bait = document.createElement("div");
          bait.className = "pub_300x250 pub_300x250m pub_728x90 text-ad textAd text_ad text-ads ad-unit ad-zone adsbox ad-banner";
          bait.style.width = "1px";
          bait.style.height = "1px";
          bait.style.position = "absolute";
          bait.style.left = "-9999px";
          bait.style.top = "-9999px";
          document.body.appendChild(bait);
          setTimeout(function () {
            var style = window.getComputedStyle(bait);
            adBlockerDetected = bait.offsetParent === null || bait.offsetHeight === 0 ||
              style.display === "none" || style.visibility === "hidden";
            document.body.removeChild(bait);
          }, 200); // give blocklist CSS rules time to actually apply
        } catch (e) {
          adBlockerDetected = false; // couldn't check — default to not flagging false positives
        }
      }
      if (document.body) runCheck();
      else document.addEventListener("DOMContentLoaded", runCheck);
    })();

    // For network-level failures with no real server response (fetch threw,
    // or XHR/beacon got nothing back) — NOT for failures that got an actual
    // HTTP status code from the real endpoint, since that means the request
    // reached the server and the ad blocker did not stop it.
    function classifyNetworkFailure(httpStatus, defaultReason) {
      if (adBlockerDetected && !httpStatus) return "likely_blocked_by_adblocker";
      return defaultReason;
    }
    var gtmLoaded = !!CONFIG.gtmContainerId ? false : null;

    // If public/monitor-early.html ran before this script finished
    // downloading (the whole point of that snippet — zero network delay),
    // restore the true native fetch/XHR/sendBeacon/Image so our own patches
    // below apply cleanly on top of the real originals for any code that
    // reads window.fetch fresh. IMPORTANT: this does NOT stop code that
    // already cached a direct reference to the early-patched functions
    // (confirmed behavior: GA4's gtag.js does this) — those calls keep
    // flowing into window.__ga4fix_buffer for as long as the page lives, so
    // the buffer is drained on a recurring interval below, never nulled.
    if (window.__ga4fix_native) {
      var n = window.__ga4fix_native;
      if (n.fetch) window.fetch = n.fetch;
      if (n.xhrOpen) XMLHttpRequest.prototype.open = n.xhrOpen;
      if (n.xhrSend) XMLHttpRequest.prototype.send = n.xhrSend;
      if (n.sendBeacon) navigator.sendBeacon = n.sendBeacon;
      if (n.imgSrcDescriptor) {
        try { Object.defineProperty(HTMLImageElement.prototype, "src", n.imgSrcDescriptor); } catch (e) {}
      }
      window.__ga4fix_native = null; // one-time restore info, safe to clear
    }
    window.__ga4fix_buffer = window.__ga4fix_buffer || [];

    var VENDOR_PATTERNS = [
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
      { vendor: "vwo", test: /dev\.visualwebsiteoptimizer\.com|vwo\.com/ },
      { vendor: "optimizely", test: /logx\.optimizely\.com|cdn\.optimizely\.com/ },
      { vendor: "onetrust", test: /cdn\.cookielaw\.org|onetrust\.com/ },
      { vendor: "cookiebot", test: /consent\.cookiebot\.com/ },
      { vendor: "cookieyes", test: /cdn-cookieyes\.com/ },
      { vendor: "osano", test: /cmp\.osano\.com/ },
      { vendor: "adobe_analytics", test: /omtrdc\.net|2o7\.net/ },
      { vendor: "tealium", test: /tags\.tiqcdn\.com/ },
      { vendor: "reddit", test: /alb\.reddit\.com|pixel\.redditmedia\.com/ }
    ];
    var GENERIC_BEACON = /\/(collect|track|pixel|beacon|tr|conv)(\?|\/|$)/i;

    // ── Call-site enrichment queue ───────────────────────────────────────
    // wrapGtag/wrapFbq/wrapTtq below used to enqueue an event directly the
    // moment gtag()/fbq()/ttq.track() was called. That was a real bug: the
    // resulting network request then ALSO got caught independently by the
    // fetch/XHR/beacon/image interception further down, so every single
    // gtag-based event was being recorded twice — once from the call site
    // (always marked "ok," regardless of whether the network request later
    // actually succeeded), once from the real network layer. Now call-site
    // hooks only record the rich parameters (item_id, transaction_id, the
    // full param object) into this short-lived queue; the network layer
    // remains the ONLY thing that enqueues an event, and it consumes a
    // matching queue entry to enrich itself when one exists.
    //
    // This block MUST be declared before drainEarlyBuffer() runs, below —
    // drainEarlyBuffer calls classifyUrl(), which calls consumePendingParams(),
    // which reads pendingCallSiteParams. It was previously declared much
    // later in the file (after classifyUrl's own definition), which worked
    // fine for every network-triggered call — those only fire later,
    // asynchronously, after this whole function has finished running once.
    // drainEarlyBuffer's very first call is synchronous, though, and runs
    // immediately if the GTM early-patch snippet already buffered
    // something — exactly the "catch GA4's first hit before the main
    // script loads" scenario this whole system exists for. At that point
    // pendingCallSiteParams hadn't been assigned yet (only hoisted as
    // undefined), which is what threw "Cannot read properties of
    // undefined (reading 'length')".
    var pendingCallSiteParams = [];
    function recordPendingParams(vendor, eventName, params) {
      pendingCallSiteParams.push({ vendor: vendor, event_name: eventName, params: params || {}, ts: Date.now() });
      if (pendingCallSiteParams.length > 50) pendingCallSiteParams.shift();
    }
    function consumePendingParams(vendor, eventName) {
      var now = Date.now();
      for (var i = pendingCallSiteParams.length - 1; i >= 0; i--) {
        var entry = pendingCallSiteParams[i];
        if (entry.vendor === vendor && entry.event_name === eventName && now - entry.ts < 3000) {
          pendingCallSiteParams.splice(i, 1);
          return entry.params;
        }
      }
      return null;
    }
    function buildParamFingerprint(params) {
      try {
        var keys = Object.keys(params || {})
          .filter(function (k) { return k !== "send_to" && k !== "event_callback"; })
          .sort();
        var normalized = keys.map(function (k) {
          var v = params[k];
          if (typeof v === "number") v = Math.round(v * 100) / 100; // normalize float noise
          return k + "=" + String(v).trim();
        });
        return normalized.join("&");
      } catch (e) {
        return null;
      }
    }
    // Fallback identifier extraction straight from the URL, for cases with
    // no matching call-site entry (network-only vendors, or a request that
    // arrived outside the 3s correlation window).
    function extractIdentifiersFromUrl(url, vendor) {
      var out = {};
      if (vendor !== "ga4") return out;
      try {
        var params = new URL(url, location.href).searchParams;
        var txn = params.get("epn.transaction_id") || params.get("ep.transaction_id") || params.get("transaction_id");
        var item = params.get("epn.item_id") || params.get("ep.item_id") || params.get("item_id");
        if (txn) out.transaction_id = txn;
        if (item) out.item_id = item;
      } catch (e) {}
      return out;
    }
    // Presence (not decoded value) of Google's Consent Mode signal on the
    // real outgoing request — ground truth independent of whether we
    // happened to catch the site's own gtag('consent', ...) call. Only
    // meaningful for GA4/Google Ads, which is what Consent Mode governs.
    function hasConsentParamsInUrl(url, vendor) {
      if (vendor !== "ga4" && vendor !== "google_ads") return null;
      try {
        var params = new URL(url, location.href).searchParams;
        return params.has("gcs") || params.has("gcd");
      } catch (e) {
        return null;
      }
    }
    function buildConsentState(requestConsentPresent) {
      var base = currentConsentState() || {};
      if (requestConsentPresent !== undefined && requestConsentPresent !== null) {
        return Object.assign({}, base, { request_consent_present: requestConsentPresent });
      }
      return base;
    }

    // Drain window.__ga4fix_buffer on a recurring timer, not just once —
    // this is what actually fixes vendor scripts that cache the early-patch
    // reference and keep feeding it events for the rest of the page's life
    // (confirmed: GA4's gtag.js does this for every event after the first).
    function drainEarlyBuffer() {
      var buf = window.__ga4fix_buffer;
      if (!buf || buf.length === 0) return;
      var pending = buf.splice(0, buf.length); // clear in place, keep the same array alive
      pending.forEach(function (rec) {
        var vendor = vendorForUrl(rec.url);
        if (vendor) {
          var classified7 = classifyUrl(rec.url, vendor);
          enqueue({
            vendor: vendor,
            event_name: classified7.event_name,
            revenue_value: classified7.revenue_value,
            currency: classified7.currency,
            transaction_id: classified7.transaction_id,
            item_id: classified7.item_id,
            param_fingerprint: classified7.param_fingerprint,
            consent_state: buildConsentState(classified7.request_consent_present),
            status: "ok"
          });
        }
      });
    }
    drainEarlyBuffer(); // catch anything already buffered before this point
    setInterval(drainEarlyBuffer, 1000);

    function vendorForUrl(url) {
      for (var i = 0; i < VENDOR_PATTERNS.length; i++) {
        if (VENDOR_PATTERNS[i].test.test(url)) return VENDOR_PATTERNS[i].vendor;
      }
      // GA4 "first-party mode" / server-side proxying routes /g/collect
      // through the site's own domain (e.g. dev-app.example.com/metrics/g/collect)
      // instead of google-analytics.com directly. The URL shape — a
      // /g/collect (or /mp/collect) path carrying a G-xxxx measurement ID —
      // is still recognizably GA4 no matter which host serves it.
      if (/\/(g|mp)\/collect(\?|$)/.test(url) && /[?&]tid=(G|UA)-/i.test(url)) return "ga4";
      if (GENERIC_BEACON.test(url)) {
        try {
          var host = new URL(url, location.href).hostname;
          if (host !== location.hostname) return "unknown:" + host;
        } catch (e) {}
      }
      return null;
    }

    // Reads the CMP's OWN consent decision directly, independent of whether
    // it's actually wired into Google Consent Mode. This is what catches
    // the real, common failure mode: a CMP is installed and the visitor
    // makes a choice, but nobody ever wrote the code that turns that choice
    // into a gtag('consent','update',...) call — so Google's consent state
    // stays stuck on its default forever, silently. Reading the CMP's own
    // state lets us catch that mismatch instead of trusting gtag alone.
    function readCmpConsent() {
      try {
        // OneTrust: window.OnetrustActiveGroups is a comma-separated string
        // of active category IDs. C0002 (performance/analytics) and C0004
        // (targeting/advertising) are OneTrust's own default category
        // numbering — most accounts keep this convention, some customize it.
        if (typeof window.OnetrustActiveGroups === "string") {
          var groups = window.OnetrustActiveGroups;
          return {
            cmp_source: "onetrust",
            cmp_analytics: groups.indexOf("C0002") !== -1 ? "granted" : "denied",
            cmp_marketing: groups.indexOf("C0004") !== -1 ? "granted" : "denied"
          };
        }
        // Cookiebot: exposes a clean, standardized boolean object — no
        // guessing at category numbering required.
        if (window.Cookiebot && window.Cookiebot.consent) {
          var cb = window.Cookiebot.consent;
          return {
            cmp_source: "cookiebot",
            cmp_analytics: cb.statistics ? "granted" : "denied",
            cmp_marketing: cb.marketing ? "granted" : "denied"
          };
        }
        // CookieYes
        if (typeof window.getCkyConsent === "function") {
          var cky = window.getCkyConsent();
          if (cky && cky.categories) {
            return {
              cmp_source: "cookieyes",
              cmp_analytics: cky.categories.analytics ? "granted" : "denied",
              cmp_marketing: cky.categories.advertisement ? "granted" : "denied"
            };
          }
        }
        // Osano
        if (window.Osano && window.Osano.cm && typeof window.Osano.cm.getConsent === "function") {
          var osanoConsent = window.Osano.cm.getConsent();
          return {
            cmp_source: "osano",
            cmp_analytics: osanoConsent.ANALYTICS === "ACCEPT" ? "granted" : "denied",
            cmp_marketing: osanoConsent.MARKETING === "ACCEPT" ? "granted" : "denied"
          };
        }
      } catch (e) {}
      return null;
    }

    function currentConsentState() {
      try {
        var base = window.__ga4fix_consent || {};
        var cmp = readCmpConsent();
        return cmp ? Object.assign({}, base, cmp) : (window.__ga4fix_consent || null);
      } catch (e) {
        return null;
      }
    }

    // Ephemeral, random per-pageview identifier — NOT stored anywhere
    // persistent (no cookie, no localStorage), so it approximates "how many
    // distinct page loads" rather than tracking a person across visits.
    // Consistent with the zero-raw-PII stance the rest of this script keeps.
    var sessionHash = Math.random().toString(36).slice(2) + Date.now().toString(36);

    // Real duplicate-event detection needs to compare against stored
    // history with proper parameter/timing logic — that lives server-side
    // in lib/detection.ts now, using the session_hash (as the page-load
    // correlation key), item_id, transaction_id, and param_fingerprint
    // this script sends with every event. A client-only version here could
    // only ever do naive vendor+event-name counting, which would falsely
    // flag completely legitimate repeats (scroll firing at each threshold,
    // an SPA firing view_item for a different product on the same URL).
    function enqueueFinding(findingType, vendor, eventName) {
      findingsQueue.push({ finding_type: findingType, vendor: vendor, event_name: eventName, page_path: location.pathname });
    }
    var findingsQueue = [];

    function enqueue(evt) {
      evt.page_path = evt.page_path || location.pathname;
      evt.consent_state = evt.consent_state || currentConsentState();
      evt.device_class = evt.device_class || (navigator.userAgent.match(/Mobi/) ? "mobile" : "desktop");
      evt.session_hash = evt.session_hash || sessionHash;
      // Timestamped the moment it actually happened, not when the batch
      // eventually gets sent (up to 4s later) or when the server receives
      // it (later still, and out of order across batches isn't guaranteed).
      // Duplicate-timing comparisons need this, not server-receipt time.
      evt.client_ts = evt.client_ts || Date.now();
      queue.push(evt);
      if (queue.length >= 20) flush();
    }

    // ── UTM + referrer capture — once per pageview, page-level like the
    // other extras (scripts_seen, vitals) ──────────────────────────────────
    function captureAcquisition() {
      var out = {};
      try {
        var params = new URLSearchParams(location.search);
        var utmSource = params.get("utm_source");
        if (utmSource) {
          out.utm_source = utmSource;
          out.utm_medium = params.get("utm_medium") || undefined;
          out.utm_campaign = params.get("utm_campaign") || undefined;
          out.utm_term = params.get("utm_term") || undefined;
          out.utm_content = params.get("utm_content") || undefined;
        }
        if (document.referrer) {
          out.referrer_domain = new URL(document.referrer).hostname;
        }
      } catch (e) {}
      return out;
    }

    // ── Network-level interception (fetch + XHR) ──────────────────────────

    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function (input, init) {
        var url = typeof input === "string" ? input : input && input.url;
        var vendor = url && vendorForUrl(url);
        var started = performance.now();
        var p = origFetch.apply(this, arguments);
        if (vendor) {
          p.then(
            function (res) {
              var classified1 = classifyUrl(url, vendor);
              enqueue({
                vendor: vendor,
                event_name: classified1.event_name,
                revenue_value: classified1.revenue_value,
                currency: classified1.currency,
                transaction_id: classified1.transaction_id,
                item_id: classified1.item_id,
                param_fingerprint: classified1.param_fingerprint,
                consent_state: buildConsentState(classified1.request_consent_present),
                status: res.status < 400 ? "ok" : "fail",
                http_status: res.status,
                latency_ms: Math.round(performance.now() - started)
              });
            },
            function () {
              var classified2 = classifyUrl(url, vendor);
              enqueue({
                vendor: vendor,
                event_name: classified2.event_name,
                revenue_value: classified2.revenue_value,
                currency: classified2.currency,
                transaction_id: classified2.transaction_id,
                item_id: classified2.item_id,
                param_fingerprint: classified2.param_fingerprint,
                consent_state: buildConsentState(classified2.request_consent_present),
                status: "fail",
                failure_reason: classifyNetworkFailure(null, "network_error")
              });
            }
          );
        }
        return p;
      };
    }

    var OrigXHR = window.XMLHttpRequest;
    if (OrigXHR) {
      var origOpen = OrigXHR.prototype.open;
      OrigXHR.prototype.open = function (method, url) {
        this.__ga4fix_url = url;
        this.__ga4fix_start = performance.now();
        return origOpen.apply(this, arguments);
      };
      var origSend = OrigXHR.prototype.send;
      OrigXHR.prototype.send = function () {
        var xhr = this;
        var vendor = xhr.__ga4fix_url && vendorForUrl(xhr.__ga4fix_url);
        if (vendor) {
          xhr.addEventListener("loadend", function () {
            var classified3 = classifyUrl(xhr.__ga4fix_url, vendor);
            var ok = xhr.status && xhr.status < 400;
            enqueue({
              vendor: vendor,
              event_name: classified3.event_name,
              revenue_value: classified3.revenue_value,
              currency: classified3.currency,
              transaction_id: classified3.transaction_id,
              item_id: classified3.item_id,
              param_fingerprint: classified3.param_fingerprint,
              consent_state: buildConsentState(classified3.request_consent_present),
              status: ok ? "ok" : "fail",
              http_status: xhr.status || undefined,
              failure_reason: ok ? undefined : classifyNetworkFailure(xhr.status, "network_error"),
              latency_ms: Math.round(performance.now() - xhr.__ga4fix_start)
            });
          });
        }
        return origSend.apply(this, arguments);
      };
    }

    // ── sendBeacon interception ─────────────────────────────────────────────
    // Google's real gtag.js prefers navigator.sendBeacon for /g/collect
    // specifically because it's guaranteed to be sent even if the page is
    // being unloaded — fetch/XHR patching alone misses this entirely.
    var origSendBeacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
    if (origSendBeacon) {
      navigator.sendBeacon = function (url, data) {
        var vendor = vendorForUrl(url);
        var result = origSendBeacon(url, data);
        if (vendor) {
          var classified4 = classifyUrl(url, vendor);
          enqueue({
            vendor: vendor,
            event_name: classified4.event_name,
            revenue_value: classified4.revenue_value,
            currency: classified4.currency,
            transaction_id: classified4.transaction_id,
            item_id: classified4.item_id,
            param_fingerprint: classified4.param_fingerprint,
            consent_state: buildConsentState(classified4.request_consent_present),
            status: result ? "ok" : "fail",
            failure_reason: result ? undefined : classifyNetworkFailure(null, "sendBeacon_queue_rejected")
          });
        }
        return result;
      };
    }

    // ── Image-pixel interception ────────────────────────────────────────────
    // Meta's real fbevents.js sends /tr as a GET via `new Image().src = url`,
    // not fetch or XHR — a classic tracking-pixel pattern. Patch the src
    // setter on the prototype so both `new Image()` and
    // `document.createElement('img')` are covered.
    try {
      var imgProto = window.HTMLImageElement.prototype;
      var origSrcDescriptor = Object.getOwnPropertyDescriptor(imgProto, "src") ||
        Object.getOwnPropertyDescriptor(Node.prototype, "src");
      if (origSrcDescriptor && origSrcDescriptor.set) {
        Object.defineProperty(imgProto, "src", {
          configurable: true,
          enumerable: origSrcDescriptor.enumerable,
          get: origSrcDescriptor.get,
          set: function (url) {
            var vendor = typeof url === "string" && vendorForUrl(url);
            if (vendor) {
              // Image pixels are fire-and-forget with no readable response;
              // treat "started loading" as ok, and listen once for a load
              // failure to flag it.
              var img = this;
              var classified5 = classifyUrl(url, vendor);
              var enrich5 = {
                transaction_id: classified5.transaction_id,
                item_id: classified5.item_id,
                param_fingerprint: classified5.param_fingerprint,
                consent_state: buildConsentState(classified5.request_consent_present)
              };
              enqueue(Object.assign({ vendor: vendor, event_name: classified5.event_name, revenue_value: classified5.revenue_value, currency: classified5.currency, status: "ok" }, enrich5));
              img.addEventListener("error", function () {
                enqueue(Object.assign({ vendor: vendor, event_name: classified5.event_name, revenue_value: classified5.revenue_value, currency: classified5.currency, status: "fail", failure_reason: classifyNetworkFailure(null, "image_pixel_error") }, enrich5));
              }, { once: true });
            }
            return origSrcDescriptor.set.call(this, url);
          }
        });
      }
    } catch (e) {
      // some browsers don't allow redefining this property — degrade
      // silently, fetch/XHR/sendBeacon coverage still applies
    }

    function guessEventName(url, vendor) {
      // GA4's real /g/collect URL and Meta's real /tr URL both already carry
      // the true event name as a query param (GA4: en=view_item,
      // begin_checkout, generate_lead, ...; Meta: ev=Purchase, ViewContent,
      // InitiateCheckout, ...). Read it directly instead of guessing from a
      // fixed list — the old version forced every event that wasn't
      // literally "purchase" or "add_to_cart" into a default of "page_view",
      // which silently mislabeled every other real event (view_item,
      // begin_checkout, generate_lead, sign_up, etc.) as a page view.
      try {
        var params = new URL(url, location.href).searchParams;
        var raw = (vendor === "ga4" && params.get("en")) ||
          (vendor === "meta" && params.get("ev")) ||
          params.get("event") || params.get("en") || params.get("ev");
        // deliberately NOT falling back to a generic "t" param — HubSpot's
        // __ptq.gif uses t= for the page TITLE, not an event type, and that
        // collision produced fake event names built from page titles
        if (raw) return normalizeEventName(raw);
      } catch (e) {}
      // fallback for vendors with no query-param convention we recognize
      return "page_view";
    }

    function normalizeEventName(raw) {
      var s = decodeURIComponent(String(raw)).trim();
      if (!s) return "page_view";
      // snake_case CamelCase vendor names, e.g. Meta's "AddToCart" -> "add_to_cart"
      s = s.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
      s = s.toLowerCase().replace(/[\s-]+/g, "_");
      return s;
    }

    // GA4's real /g/collect URL encodes custom event parameters (anything
    // beyond the reserved ones like en, tid, dl) with a prefix: ep.<name>
    // for strings, epn.<name> for numbers. A GTM "GA4 Event" tag sending a
    // custom "value"/"currency" parameter (exactly how a Purchase event is
    // typically configured) shows up as epn.value / ep.currency in the real
    // request, not as plain value=/currency= — reading those directly
    // instead of the unprefixed names is what makes revenue/currency
    // actually populate instead of every purchase looking like it's
    // "missing required fields."
    function extractGa4Params(url) {
      try {
        var params = new URL(url, location.href).searchParams;
        var revenueRaw = params.get("epn.value") || params.get("ep.value") || params.get("value");
        var currency = params.get("ep.currency") || params.get("currency");
        var out = {};
        if (revenueRaw !== null && revenueRaw !== undefined && revenueRaw !== "") {
          var n = Number(revenueRaw);
          if (!isNaN(n)) out.revenue_value = n;
        }
        if (currency) out.currency = currency;
        return out;
      } catch (e) {
        return {};
      }
    }

    // Single entry point every network-interception call site uses: event
    // name plus, for GA4 specifically, revenue/currency if present. Keeping
    // this in one place means every call site (fetch, XHR, sendBeacon,
    // Image, the early-buffer drain) stays consistent automatically.
    function classifyUrl(url, vendor) {
      var eventName = guessEventName(url, vendor);
      var out = { event_name: eventName };
      if (vendor === "ga4") {
        var extras = extractGa4Params(url);
        if (extras.revenue_value !== undefined) out.revenue_value = extras.revenue_value;
        if (extras.currency !== undefined) out.currency = extras.currency;
      }

      // Enrich with the matching call-site params if this network request
      // corresponds to a gtag/fbq/ttq call we intercepted a moment ago —
      // this is where item_id, transaction_id, and the full parameter
      // fingerprint (used for duplicate-event detection) actually come
      // from, since URL query strings don't reliably expose everything a
      // raw JS call does.
      var callSiteParams = consumePendingParams(vendor, eventName);
      if (callSiteParams) {
        if (out.revenue_value === undefined && callSiteParams.value !== undefined) out.revenue_value = callSiteParams.value;
        if (out.currency === undefined && callSiteParams.currency !== undefined) out.currency = callSiteParams.currency;
        if (callSiteParams.transaction_id !== undefined) out.transaction_id = String(callSiteParams.transaction_id);
        if (callSiteParams.item_id !== undefined) out.item_id = String(callSiteParams.item_id);
        out.param_fingerprint = buildParamFingerprint(callSiteParams);
      } else {
        var urlIds = extractIdentifiersFromUrl(url, vendor);
        if (urlIds.transaction_id !== undefined) out.transaction_id = urlIds.transaction_id;
        if (urlIds.item_id !== undefined) out.item_id = urlIds.item_id;
      }

      out.request_consent_present = hasConsentParamsInUrl(url, vendor);
      return out;
    }

    function wrapGtag() {
      if (typeof window.gtag !== "function" || window.gtag.__ga4fix_wrapped) return;
      var orig = window.gtag;
      window.gtag = function () {
        var args = Array.prototype.slice.call(arguments);
        if (args[0] === "consent") {
          window.__ga4fix_consent = Object.assign({}, window.__ga4fix_consent, args[2] || {});
        }
        if (args[0] === "event") {
          recordPendingParams("ga4", args[1], args[2] || {});
        }
        return orig.apply(this, args);
      };
      window.gtag.__ga4fix_wrapped = true;
    }

    function wrapFbq() {
      if (typeof window.fbq !== "function" || window.fbq.__ga4fix_wrapped) return;
      var orig = window.fbq;
      window.fbq = function () {
        var args = Array.prototype.slice.call(arguments);
        // Meta's real API splits standard events (track) from custom events
        // (trackCustom) into two different first arguments — both need
        // catching here, or a site using trackCustom for its own event names
        // would be invisible at this call-site level.
        if (args[0] === "track" || args[0] === "trackCustom") {
          recordPendingParams("meta", args[1], args[2] || {});
        }
        return orig.apply(this, args);
      };
      window.fbq.__ga4fix_wrapped = true;
      if (orig) Object.keys(orig).forEach(function (k) { window.fbq[k] = orig[k]; });
    }

    function wrapTtq() {
      if (typeof window.ttq !== "object" || !window.ttq || typeof window.ttq.track !== "function" || window.ttq.__ga4fix_wrapped) return;
      var orig = window.ttq.track;
      window.ttq.track = function (name, params) {
        recordPendingParams("tiktok", name, params || {});
        return orig.apply(this, arguments);
      };
      window.ttq.__ga4fix_wrapped = true;
    }

    var wrapAttempts = 0;
    var wrapPoll = setInterval(function () {
      wrapGtag();
      wrapFbq();
      wrapTtq();
      wrapAttempts++;
      if (wrapAttempts > 20) clearInterval(wrapPoll);
    }, 500);

    // ── GTM container load detection ────────────────────────────────────────

    if (CONFIG.gtmContainerId) {
      window.dataLayer = window.dataLayer || [];
      var origPush = window.dataLayer.push;
      window.dataLayer.push = function () {
        for (var i = 0; i < arguments.length; i++) {
          var item = arguments[i];
          if (item && (item.event === "gtm.js" || item.event === "gtm.load")) {
            gtmLoaded = true;
          }
        }
        return origPush.apply(this, arguments);
      };
      setTimeout(function () {
        // Primary, more reliable signal: GTM's real gtm.js sets
        // window.google_tag_manager[containerId] once it has initialized —
        // this is what most tag-debugging tools check. The dataLayer.push
        // sniffing above is a secondary signal only; it can miss cases
        // where dataLayer gets reassigned to a fresh array after we patch
        // it, or the container uses a renamed dataLayer variable.
        var gtmObjectPresent = !!(window.google_tag_manager && window.google_tag_manager[CONFIG.gtmContainerId]);
        if (!gtmLoaded && !gtmObjectPresent) {
          enqueue({ vendor: "gtm", event_name: "container_load", status: "fail", gtm_loaded: false, failure_reason: "gtm_js_not_observed" });
        }
      }, 10000);
    }

    // ── Console error capture ─────────────────────────────────────────────

    window.addEventListener("error", function () {
      consoleErrorCount++;
    });
    window.addEventListener("unhandledrejection", function () {
      consoleErrorCount++;
    });

    // ── Script inventory ──────────────────────────────────────────────────

    function collectScriptHosts() {
      var hosts = [];
      var scripts = document.getElementsByTagName("script");
      for (var i = 0; i < scripts.length; i++) {
        var src = scripts[i].src;
        if (!src) continue;
        try {
          hosts.push(new URL(src).hostname);
        } catch (e) {}
      }
      return hosts;
    }

    // ── Core Web Vitals ─────────────────────────────────────────────────────

    var vitals = {};
    try {
      new PerformanceObserver(function (list) {
        var entries = list.getEntries();
        vitals.lcp_ms = Math.round(entries[entries.length - 1].startTime);
      }).observe({ type: "largest-contentful-paint", buffered: true });

      var clsValue = 0;
      new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (entry) {
          if (!entry.hadRecentInput) clsValue += entry.value;
        });
        vitals.cls = Math.round(clsValue * 1000) / 1000;
      }).observe({ type: "layout-shift", buffered: true });

      new PerformanceObserver(function (list) {
        var entries = list.getEntries();
        var last = entries[entries.length - 1];
        if (last) vitals.inp_ms = Math.round(last.duration);
      }).observe({ type: "event", buffered: true });

      new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (entry) {
          if (entry.name === "first-contentful-paint") vitals.fcp_ms = Math.round(entry.startTime);
        });
      }).observe({ type: "paint", buffered: true });

      var navEntries = performance.getEntriesByType("navigation");
      if (navEntries && navEntries[0]) {
        vitals.ttfb_ms = Math.round(navEntries[0].responseStart);
      }
    } catch (e) {}

    // ── Per-vendor script load time ──────────────────────────────────────
    // Real, measured download+parse time per vendor script — NOT an
    // estimate of "ms added to LCP." A true LCP-impact estimate needs
    // cross-site comparison (pages with the tag vs without it), which this
    // single-site deployment can't produce honestly. This is the metric we
    // can actually measure directly.
    var scriptTimingsPending = {};
    try {
      new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (entry) {
          try {
            var vendor = vendorForUrl(entry.name);
            if (!vendor || vendor.indexOf("unknown:") === 0) return;
            if (!scriptTimingsPending[vendor]) scriptTimingsPending[vendor] = [];
            scriptTimingsPending[vendor].push(Math.round(entry.duration));
          } catch (e) {}
        });
      }).observe({ type: "resource", buffered: true });
    } catch (e) {}

    // ── Flush ─────────────────────────────────────────────────────────────

    function flush() {
      if (queue.length === 0 && findingsQueue.length === 0) return;
      var batch = queue.splice(0, queue.length);
      if (batch.length > 0) {
        batch[0].scripts_seen = collectScriptHosts();
        batch[0].lcp_ms = batch[0].lcp_ms || vitals.lcp_ms;
        batch[0].cls = batch[0].cls || vitals.cls;
        batch[0].inp_ms = batch[0].inp_ms || vitals.inp_ms;
        batch[0].fcp_ms = batch[0].fcp_ms || vitals.fcp_ms;
        batch[0].ttfb_ms = batch[0].ttfb_ms || vitals.ttfb_ms;
        batch[0].console_errors = consoleErrorCount;
        consoleErrorCount = 0;
        if (Object.keys(scriptTimingsPending).length > 0) {
          batch[0].script_timings = scriptTimingsPending;
          scriptTimingsPending = {};
        }
        var acquisition = captureAcquisition();
        for (var k in acquisition) batch[0][k] = acquisition[k];
      }

      var findings = findingsQueue.splice(0, findingsQueue.length);

      var body = JSON.stringify({ api_key: CONFIG.apiKey, events: batch, findings: findings });
      // Deliberately not using navigator.sendBeacon here: it always sends
      // requests with credentials included (cookies), which CORS then
      // forbids pairing with a wildcard Access-Control-Allow-Origin — and
      // this endpoint has no cookies to send anyway, since auth is the
      // api_key in the body. fetch + keepalive gets the same "survives page
      // unload" behavior with credentials under our control.
      fetch(INGEST_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body,
        keepalive: true,
        credentials: "omit"
      }).then(function (res) {
        // A non-2xx here means the request reached the server and was
        // rejected — wrong api_key, a paused site, a server-side error.
        // Previously this was completely silent: .catch() only fires on
        // network-level failures (DNS, connection refused, CORS), not on a
        // real HTTP error response, so a rejected ingest call never showed
        // up anywhere at all.
        if (!res.ok) {
          res.text().then(function (text) {
            console.warn("[ga4fix] ingest rejected the request (HTTP " + res.status + "): " + text);
          }).catch(function () {
            console.warn("[ga4fix] ingest rejected the request (HTTP " + res.status + ")");
          });
        }
      }).catch(function (err) {
        console.warn("[ga4fix] could not reach the ingest endpoint at all: " + err.message);
      });
    }

    setInterval(flush, FLUSH_INTERVAL_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") flush();
    });
    window.addEventListener("pagehide", flush);

    enqueue({ vendor: "ga4fix", event_name: "page_view", status: "ok" });
  }
})();
