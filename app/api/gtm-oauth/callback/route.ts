import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const siteId = req.nextUrl.searchParams.get("state");
  const oauthError = req.nextUrl.searchParams.get("error");
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin;

  if (oauthError || !code || !siteId) {
    return NextResponse.redirect(`${appUrl}/sites/${siteId || ""}?gtm_oauth=error`);
  }

  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return NextResponse.redirect(`${appUrl}/sites/${siteId}?gtm_oauth=not_configured`);
  }

  const redirectUri = `${appUrl}/api/gtm-oauth/callback`;

  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code"
      }).toString()
    });
    const tokenJson = await tokenRes.json();

    if (!tokenRes.ok || !tokenJson.access_token) {
      console.error("[gtm-oauth] token exchange failed", tokenJson);
      return NextResponse.redirect(`${appUrl}/sites/${siteId}?gtm_oauth=token_error`);
    }

    const expiresAt = new Date(Date.now() + (tokenJson.expires_in || 3600) * 1000);

    await pool.query(
      `insert into gtm_oauth_tokens (site_id, access_token, refresh_token, expires_at)
       values ($1,$2,$3,$4)
       on conflict (site_id) do update set
         access_token = $2,
         refresh_token = coalesce($3, gtm_oauth_tokens.refresh_token),
         expires_at = $4,
         updated_at = now()`,
      [siteId, tokenJson.access_token, tokenJson.refresh_token || null, expiresAt]
    );

    // Discovery: the public "GTM-XXXXXXX" ID isn't directly usable with the
    // Admin API — we need Google's internal account/container/workspace IDs,
    // found by walking the account list until the publicId matches.
    const siteRes = await pool.query("select gtm_container_id from sites where id = $1", [siteId]);
    const publicContainerId = siteRes.rows[0]?.gtm_container_id;

    if (publicContainerId) {
      const discovered = await discoverContainer(tokenJson.access_token, publicContainerId);
      if (discovered) {
        await pool.query(
          `update gtm_oauth_tokens
           set gtm_account_id = $1, gtm_internal_container_id = $2, gtm_workspace_id = $3
           where site_id = $4`,
          [discovered.accountId, discovered.containerId, discovered.workspaceId, siteId]
        );
        return NextResponse.redirect(`${appUrl}/sites/${siteId}?gtm_oauth=connected`);
      }
      return NextResponse.redirect(`${appUrl}/sites/${siteId}?gtm_oauth=container_not_found`);
    }

    return NextResponse.redirect(`${appUrl}/sites/${siteId}?gtm_oauth=connected_no_container`);
  } catch (err: any) {
    console.error("[gtm-oauth] callback failed", err.message);
    return NextResponse.redirect(`${appUrl}/sites/${siteId}?gtm_oauth=error`);
  }
}

async function discoverContainer(accessToken: string, publicContainerId: string) {
  const accountsRes = await fetch("https://www.googleapis.com/tagmanager/v2/accounts", {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!accountsRes.ok) return null;
  const accountsJson = await accountsRes.json();

  for (const account of accountsJson.account || []) {
    const containersRes = await fetch(`https://www.googleapis.com/tagmanager/v2/${account.path}/containers`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!containersRes.ok) continue;
    const containersJson = await containersRes.json();

    for (const container of containersJson.container || []) {
      if (container.publicId === publicContainerId) {
        const workspacesRes = await fetch(`https://www.googleapis.com/tagmanager/v2/${container.path}/workspaces`, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (!workspacesRes.ok) return null;
        const workspacesJson = await workspacesRes.json();
        const workspace = (workspacesJson.workspace || [])[0];
        return {
          accountId: account.accountId,
          containerId: container.containerId,
          workspaceId: workspace ? workspace.workspaceId : null
        };
      }
    }
  }
  return null;
}
