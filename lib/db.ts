import { Pool } from "pg";

declare global {
  // eslint-disable-next-line no-var
  var __checkpointPool: Pool | undefined;
}

// Reused across hot reloads in dev, and across requests in the same
// persistent Render process (this app assumes a long-lived Node server,
// not a serverless/edge runtime).
export const pool =
  global.__checkpointPool ??
  new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL?.includes("localhost") ? undefined : { rejectUnauthorized: false }
  });

if (!global.__checkpointPool) global.__checkpointPool = pool;
