"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ResponsiveContainer, ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, PieChart, Pie, Cell } from "recharts";

type Site = { id: string; domain: string; status: string; gtm_container_id: string | null; ga4_measurement_id: string | null };
type TagEvent = {
  id: number;
  site_id: string;
  vendor: string;
  event_name: string;
  status: "ok" | "fail" | "warn";
  page_path: string | null;
  failure_reason: string | null;
  created_at: string;
};
type Alert = { id: string; site_id: string; domain: string; vendor: string; event_name: string | null; severity: string; message: string; probable_cause: string | null; created_at: string };
type SeriesPoint = { time: string; total: number; success: number; success_rate: number | null };
type SeverityCounts = { critical: number; warning: number; info: number };

const SEVERITY_COLORS: Record<string, string> = {
  critical: "var(--critical)",
  warning: "var(--warn)",
  info: "var(--accent)"
};

export default function DashboardClient({
  initialSites,
  initialEvents,
  initialAlerts,
  series = [],
  severityCounts = { critical: 0, warning: 0, info: 0 },
  siteHealth = {}
}: {
  initialSites: Site[];
  initialEvents: TagEvent[];
  initialAlerts: Alert[];
  series: SeriesPoint[];
  severityCounts: SeverityCounts;
  siteHealth: Record<string, number>;
}) {
  const [sites, setSites] = useState<Site[]>(initialSites);
  const [events, setEvents] = useState<TagEvent[]>(initialEvents);
  const [alerts, setAlerts] = useState<Alert[]>(initialAlerts);
  const [domain, setDomain] = useState("");
  const [gtmId, setGtmId] = useState("");
  const [ga4Id, setGa4Id] = useState("");
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    const es = new EventSource("/api/stream");
    es.onmessage = (msg) => {
      const data = JSON.parse(msg.data);
      if (data.kind === "tag_event") setEvents((prev) => [data.payload, ...prev].slice(0, 50));
      if (data.kind === "alert") setAlerts((prev) => [data.payload, ...prev].slice(0, 10));
    };
    return () => es.close();
  }, []);

  async function refreshSites() {
    const res = await fetch("/api/sites");
    const json = await res.json();
    setSites(json.sites ?? []);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    await fetch("/api/sites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ domain, gtm_container_id: gtmId || undefined, ga4_measurement_id: ga4Id || undefined })
    });
    setDomain("");
    setGtmId("");
    setGa4Id("");
    setCreating(false);
    refreshSites();
  }

  const siteName = (id: string) => sites.find((s) => s.id === id)?.domain ?? id.slice(0, 8);

  const perTagStatus = useMemo(() => {
    const map = new Map<string, TagEvent>();
    for (const e of events) {
      const key = `${e.site_id}:${e.vendor}:${e.event_name}`;
      if (!map.has(key)) map.set(key, e);
    }
    return Array.from(map.values()).slice(0, 9);
  }, [events]);

  // Collapse consecutive identical events into one display row with a
  // count — a chatty vendor firing a dozen near-identical events in one
  // second was flooding the log and burying real signal.
  const groupedEvents = useMemo(() => {
    const groups: { event: TagEvent; count: number }[] = [];
    for (const e of events) {
      const last = groups[groups.length - 1];
      const sameAsLast =
        last &&
        last.event.site_id === e.site_id &&
        last.event.vendor === e.vendor &&
        last.event.event_name === e.event_name &&
        last.event.status === e.status &&
        last.event.page_path === e.page_path;
      if (sameAsLast) last.count += 1;
      else groups.push({ event: e, count: 1 });
    }
    return groups;
  }, [events]);

  const severityData = [
    { name: "Critical", value: severityCounts.critical, color: SEVERITY_COLORS.critical },
    { name: "Warning", value: severityCounts.warning, color: SEVERITY_COLORS.warning },
    { name: "Info", value: severityCounts.info, color: SEVERITY_COLORS.info }
  ].filter((d) => d.value > 0);
  const totalAlerts24h = severityCounts.critical + severityCounts.warning + severityCounts.info;

  function healthBadge(siteId: string) {
    const rate = siteHealth[siteId];
    if (rate === undefined) return <span className="badge info">no data</span>;
    const cls = rate >= 0.95 ? "good" : rate >= 0.8 ? "warn" : "bad";
    return <span className={`badge ${cls}`}>{Math.round(rate * 100)}%</span>;
  }

  return (
    <div>
      <h1>Dashboard</h1>
      <p className="subtitle">Add a site, paste its snippet, watch tags fire live across your whole portfolio. No login needed.</p>

      <div className="grid grid-3" style={{ marginBottom: 20 }}>
        <div className="panel">
          <div className="stat-label">Sites monitored</div>
          <div className="stat-value">{sites.length}</div>
        </div>
        <div className="panel">
          <div className="stat-label">Events, last 24h</div>
          <div className="stat-value">{series.reduce((sum, s) => sum + s.total, 0).toLocaleString()}</div>
        </div>
        <div className="panel">
          <div className="stat-label">Alerts, last 24h</div>
          <div className="stat-value">{totalAlerts24h}</div>
        </div>
      </div>

      <div className="grid" style={{ gridTemplateColumns: "2fr 1fr", gap: 20, marginBottom: 20 }}>
        <div className="panel">
          <h2>Event volume & success rate — all sites, last 24h</h2>
          <p className="subtitle">Hourly. Bars are total fires across every site, the line is overall success rate.</p>
          {series.length > 0 ? (
            <ResponsiveContainer width="100%" height={240}>
              <ComposedChart data={series}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--panel-border)" />
                <XAxis dataKey="time" tickFormatter={(t) => new Date(t).toLocaleTimeString([], { hour: "2-digit" })} stroke="var(--text-dim)" fontSize={12} />
                <YAxis yAxisId="left" stroke="var(--text-dim)" fontSize={12} allowDecimals={false} />
                <YAxis yAxisId="right" orientation="right" stroke="var(--text-dim)" fontSize={12} domain={[0, 100]} unit="%" />
                <Tooltip contentStyle={{ background: "var(--panel)", border: "1px solid var(--panel-border)", borderRadius: 8 }} labelFormatter={(t) => new Date(t).toLocaleString()} />
                <Legend />
                <Bar yAxisId="left" dataKey="total" name="Fires" fill="var(--accent)" radius={[3, 3, 0, 0]} />
                <Line yAxisId="right" type="monotone" dataKey="success_rate" name="Success rate %" stroke="var(--ok)" strokeWidth={2} dot={false} />
              </ComposedChart>
            </ResponsiveContainer>
          ) : (
            <p className="subtitle" style={{ margin: 0 }}>No events in the last 24 hours yet.</p>
          )}
        </div>

        <div className="panel">
          <h2>Alert severity — last 24h</h2>
          {totalAlerts24h > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
              <ResponsiveContainer width="100%" height={160}>
                <PieChart>
                  <Pie data={severityData} dataKey="value" innerRadius={40} outerRadius={65} paddingAngle={2}>
                    {severityData.map((d, i) => <Cell key={i} fill={d.color} />)}
                  </Pie>
                  <Tooltip contentStyle={{ background: "var(--panel)", border: "1px solid var(--panel-border)", borderRadius: 8 }} />
                </PieChart>
              </ResponsiveContainer>
              <div style={{ width: "100%" }}>
                {severityData.map((d) => (
                  <p key={d.name} className="subtitle" style={{ margin: "2px 0" }}>
                    <span style={{ color: d.color }}>■</span> {d.name}: {d.value}
                  </p>
                ))}
              </div>
            </div>
          ) : (
            <p className="subtitle" style={{ margin: 0 }}>No alerts in the last 24 hours — good sign.</p>
          )}
        </div>
      </div>

      <form onSubmit={handleCreate} className="panel">
        <h2>Add a site</h2>
        <div className="grid" style={{ gridTemplateColumns: "1fr 1fr 1fr", gap: 12 }}>
          <div>
            <label htmlFor="domain">Domain</label>
            <input id="domain" required placeholder="shop.example.com" value={domain} onChange={(e) => setDomain(e.target.value)} />
          </div>
          <div>
            <label htmlFor="gtm">GTM container ID</label>
            <input id="gtm" placeholder="GTM-XXXXXXX" value={gtmId} onChange={(e) => setGtmId(e.target.value)} />
          </div>
          <div>
            <label htmlFor="ga4">GA4 measurement ID</label>
            <input id="ga4" placeholder="G-XXXXXXX" value={ga4Id} onChange={(e) => setGa4Id(e.target.value)} />
          </div>
        </div>
        <div style={{ marginTop: 16 }}>
          <button className="btn" type="submit" disabled={creating}>
            {creating ? "Adding…" : "Add site & get snippet"}
          </button>
        </div>
      </form>

      <div className="panel">
        <h2>Your sites</h2>
        <table>
          <thead>
            <tr><th>Domain</th><th>Status</th><th>Health (24h)</th><th>GTM</th><th></th></tr>
          </thead>
          <tbody>
            {sites.map((s) => (
              <tr key={s.id}>
                <td>{s.domain}</td>
                <td><span className={`status-dot ${s.status === "active" ? "ok" : "warn"}`} />{s.status}</td>
                <td>{healthBadge(s.id)}</td>
                <td>{s.gtm_container_id ?? "—"}</td>
                <td><Link href={`/sites/${s.id}`}>Configure →</Link></td>
              </tr>
            ))}
            {sites.length === 0 && <tr><td colSpan={5} className="subtitle">No sites yet — add one above.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="grid grid-3" style={{ marginBottom: 24 }}>
        {perTagStatus.length === 0 && (
          <div className="panel">
            <p className="subtitle" style={{ margin: 0 }}>No live events yet. Install the snippet to see data here.</p>
          </div>
        )}
        {perTagStatus.map((e) => (
          <div className="panel" key={`${e.site_id}-${e.vendor}-${e.event_name}`}>
            <div className="stat-label">
              <span className={`status-dot ${e.status === "ok" ? "ok" : e.status === "warn" ? "warn" : "critical"}`} />
              {siteName(e.site_id)}
            </div>
            <div className="stat-value" style={{ fontSize: 16, marginTop: 8 }}>{e.vendor} · {e.event_name}</div>
            <div className="subtitle" style={{ margin: "4px 0 0", fontSize: 12 }}>
              {e.status === "ok" ? "operational" : e.failure_reason || e.status}
            </div>
          </div>
        ))}
      </div>

      <h2>Recent alerts</h2>
      <div className="panel">
        <table>
          <thead><tr><th>Time</th><th>Site</th><th>Tag</th><th>Severity</th><th>Message</th></tr></thead>
          <tbody>
            {alerts.map((a) => (
              <tr key={a.id}>
                <td className="subtitle" style={{ fontFamily: "var(--mono)" }}>{new Date(a.created_at).toLocaleTimeString()}</td>
                <td>{a.domain}</td>
                <td>{a.vendor} {a.event_name ?? ""}</td>
                <td><span className={`badge ${a.severity}`}>{a.severity}</span></td>
                <td>{a.message}</td>
              </tr>
            ))}
            {alerts.length === 0 && <tr><td colSpan={5} className="subtitle">No alerts yet.</td></tr>}
          </tbody>
        </table>
      </div>

      <h2>Signal log</h2>
      <div className="log">
        {events.length === 0 && <div className="log-row log-time">waiting for events…</div>}
        {groupedEvents.map((g) => (
          <div className="log-row" key={g.event.id}>
            <span className="log-time">{new Date(g.event.created_at).toLocaleTimeString()}</span>
            <span className={`log-tag ${g.event.status === "ok" ? "ok" : g.event.status === "warn" ? "warn" : "fail"}`}>{g.event.status}</span>
            <span>{siteName(g.event.site_id)}</span>
            <span>{g.event.vendor}</span>
            <span>{g.event.event_name}</span>
            <span className="log-time">{g.event.page_path ?? ""}</span>
            {g.count > 1 && <span className="log-count">×{g.count}</span>}
            {g.event.failure_reason && <span className="log-tag fail">{g.event.failure_reason}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
