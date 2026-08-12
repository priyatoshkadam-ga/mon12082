// Plain CommonJS — used by jobs.js, kept out of Next.js's webpack/edge
// bundling for the same reason as jobs.js and synthetic.js.
const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: (process.env.DATABASE_URL || "").includes("localhost") ? undefined : { rejectUnauthorized: false }
});

async function refreshAccessToken(refreshToken) {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token"
    }).toString()
  });
  const json = await res.json();
  if (!res.ok) throw new Error("token refresh failed: " + JSON.stringify(json));
  return json;
}

async function getValidAccessToken(siteId) {
  const res = await pool.query("select * from gtm_oauth_tokens where site_id = $1", [siteId]);
  const row = res.rows[0];
  if (!row) return null;

  // Refresh if expired or about to expire within a minute
  if (new Date(row.expires_at).getTime() > Date.now() + 60000) {
    return row;
  }

  const refreshed = await refreshAccessToken(row.refresh_token);
  const expiresAt = new Date(Date.now() + (refreshed.expires_in || 3600) * 1000);
  await pool.query(
    "update gtm_oauth_tokens set access_token = $1, expires_at = $2, updated_at = now() where site_id = $3",
    [refreshed.access_token, expiresAt, siteId]
  );
  row.access_token = refreshed.access_token;
  row.expires_at = expiresAt;
  return row;
}

// Returns { tagId: friendlyName } for a site, or null if there's no OAuth
// connection, discovery never completed, or the API call fails for any
// reason. This is genuinely best-effort — I could not test this function
// against real Google credentials, unlike the CMP-read, script-timing, and
// synthetic-check pieces, which were all validated against live data or a
// real browser during development. Callers must fall back gracefully.
async function getFriendlyTagNames(siteId) {
  try {
    const token = await getValidAccessToken(siteId);
    if (!token || !token.gtm_account_id || !token.gtm_internal_container_id || !token.gtm_workspace_id) {
      return null;
    }

    const path = `accounts/${token.gtm_account_id}/containers/${token.gtm_internal_container_id}/workspaces/${token.gtm_workspace_id}`;
    const res = await fetch(`https://www.googleapis.com/tagmanager/v2/${path}/tags`, {
      headers: { Authorization: `Bearer ${token.access_token}` }
    });
    if (!res.ok) return null;
    const json = await res.json();

    const map = {};
    for (const tag of json.tag || []) {
      map[tag.tagId] = tag.name;
    }
    return map;
  } catch (e) {
    console.error("[gtm-api] friendly name lookup failed:", e.message);
    return null;
  }
}

module.exports = { getFriendlyTagNames };
