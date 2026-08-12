import { pool } from "./db";

export async function snapshotAndDiffGtm(siteId: string, gtmContainerId: string) {
  const containerJson = await fetchPublicContainer(gtmContainerId);
  if (!containerJson) return;

  const prevRes = await pool.query(
    "select * from gtm_snapshots where site_id = $1 order by fetched_at desc limit 1",
    [siteId]
  );
  const previous = prevRes.rows[0];

  await pool.query(
    "insert into gtm_snapshots (site_id, container_json, container_version) values ($1,$2,$3)",
    [siteId, containerJson, containerJson.containerVersionId ?? null]
  );

  if (!previous) return; // first snapshot, nothing to diff against yet

  const changes = diffContainers(previous.container_json, containerJson);
  if (changes.length === 0) return;

  for (const c of changes) {
    await pool.query(
      "insert into gtm_changes (site_id, change_type, entity_name, detail, container_version) values ($1,$2,$3,$4,$5)",
      [siteId, c.change_type, c.entity_name, c.detail, containerJson.containerVersionId ?? null]
    );
  }
}

async function fetchPublicContainer(gtmContainerId: string): Promise<any | null> {
  try {
    const res = await fetch(`https://www.googletagmanager.com/gtm.js?id=${gtmContainerId}`);
    if (!res.ok) return null;
    const body = await res.text();
    const match = body.match(/({\s*"resource"\s*:[\s\S]*?})\s*,\s*"runtime"/);
    if (!match) return null;
    return JSON.parse(match[1]).resource;
  } catch {
    return null;
  }
}

type Change = { change_type: string; entity_name: string; detail: any };

function diffContainers(prev: any, next: any): Change[] {
  const changes: Change[] = [];
  const prevTags = indexByName(prev?.tags);
  const nextTags = indexByName(next?.tags);

  for (const name of Object.keys(nextTags)) {
    if (!prevTags[name]) {
      changes.push({ change_type: "tag_added", entity_name: name, detail: nextTags[name] });
    } else if (JSON.stringify(prevTags[name]) !== JSON.stringify(nextTags[name])) {
      changes.push({
        change_type: "tag_modified",
        entity_name: name,
        detail: { before: prevTags[name], after: nextTags[name] }
      });
    }
  }
  for (const name of Object.keys(prevTags)) {
    if (!nextTags[name]) changes.push({ change_type: "tag_removed", entity_name: name, detail: prevTags[name] });
  }
  return changes;
}

function indexByName(tags: any[] | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  for (const t of tags ?? []) out[t.name ?? t.tagId] = t;
  return out;
}

export async function findRecentGtmCause(siteId: string, lookbackMinutes = 120): Promise<string | null> {
  const res = await pool.query(
    `select * from gtm_changes where site_id = $1 and detected_at >= now() - interval '${lookbackMinutes} minutes' order by detected_at desc limit 1`,
    [siteId]
  );
  if (res.rows.length === 0) return null;
  const c = res.rows[0];
  const minutesAgo = Math.round((Date.now() - new Date(c.detected_at).getTime()) / 60_000);
  return `GTM container ${c.change_type.replace("_", " ")} — "${c.entity_name}" — ${minutesAgo}m ago`;
}
