"use client";

import { useEffect, useMemo, useState } from "react";
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Cell } from "recharts";

type Alert = {
  id: string;
  domain: string;
  vendor: string;
  event_name: string | null;
  severity: string;
  rule_type: string;
  message: string;
  probable_cause: string | null;
  status: "open" | "acked" | "resolved";
  created_at: string;
};

const SEVERITY_COLOR: Record<string, string> = { critical: "var(--critical)", warning: "var(--warn)", info: "var(--accent)" };

export default function AlertsPage() {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [filter, setFilter] = useState<"open" | "all">("open");

  async function load() {
    const res = await fetch("/api/alerts");
    const json = await res.json();
    setAlerts(json.alerts ?? []);
  }

  useEffect(() => {
    load();
    const interval = setInterval(load, 15000);
    return () => clearInterval(interval);
  }, []);

  async function setStatus(id: string, status: "open" | "acked" | "resolved") {
    await fetch(`/api/alerts/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status })
    });
    load();
  }

  const visible = filter === "open" ? alerts.filter((a) => a.status !== "resolved") : alerts;

  const openCount = alerts.filter((a) => a.status === "open").length;
  const criticalOpenCount = alerts.filter((a) => a.status === "open" && a.severity === "critical").length;

  // Top rule types by count, for the "what's actually firing" chart —
  // more useful than raw severity alone, since it shows WHICH kind of
  // problem is most common right now.
  const ruleTypeBreakdown = useMemo(() => {
    const counts: Record<string, { count: number; severity: string }> = {};
    for (const a of alerts) {
      if (!counts[a.rule_type]) counts[a.rule_type] = { count: 0, severity: a.severity };
      counts[a.rule_type].count += 1;
    }
    return Object.entries(counts)
      .map(([rule_type, v]) => ({ rule_type, count: v.count, severity: v.severity }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
  }, [alerts]);

  return (
    <div>
      <h1>Alerts</h1>
      <p className="subtitle">Every alert that fired, with the probable cause when a correlated GTM change was found.</p>

      <div className="grid grid-3" style={{ marginBottom: 20 }}>
        <div className="panel">
          <div className="stat-label">Open alerts</div>
          <div className="stat-value">{openCount}</div>
        </div>
        <div className="panel">
          <div className="stat-label">Open & critical</div>
          <div className="stat-value" style={{ color: criticalOpenCount > 0 ? "var(--critical)" : undefined }}>{criticalOpenCount}</div>
        </div>
        <div className="panel">
          <div className="stat-label">Total logged</div>
          <div className="stat-value">{alerts.length}</div>
        </div>
      </div>

      {ruleTypeBreakdown.length > 0 && (
        <div className="panel">
          <h2>Most common alert types</h2>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={ruleTypeBreakdown} layout="vertical" margin={{ left: 20 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--panel-border)" />
              <XAxis type="number" stroke="var(--text-dim)" fontSize={12} allowDecimals={false} />
              <YAxis type="category" dataKey="rule_type" stroke="var(--text-dim)" fontSize={12} width={160} />
              <Tooltip contentStyle={{ background: "var(--panel)", border: "1px solid var(--panel-border)", borderRadius: 8 }} />
              <Bar dataKey="count" radius={[0, 3, 3, 0]}>
                {ruleTypeBreakdown.map((d, i) => <Cell key={i} fill={SEVERITY_COLOR[d.severity] ?? "var(--accent)"} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      <div className="tabs">
        <button className={`tab ${filter === "open" ? "active" : ""}`} onClick={() => setFilter("open")}>Open + acknowledged</button>
        <button className={`tab ${filter === "all" ? "active" : ""}`} onClick={() => setFilter("all")}>All, including resolved</button>
      </div>

      <div className="panel">
        <table>
          <thead>
            <tr><th>Time</th><th>Site</th><th>Tag</th><th>Severity</th><th>Message</th><th>Probable cause</th><th>Status</th><th></th></tr>
          </thead>
          <tbody>
            {visible.map((a) => (
              <tr key={a.id}>
                <td className="subtitle" style={{ fontFamily: "var(--mono)" }}>{new Date(a.created_at).toLocaleString()}</td>
                <td>{a.domain}</td>
                <td>{a.vendor} {a.event_name ?? ""}</td>
                <td><span className={`badge ${a.severity}`}>{a.severity}</span></td>
                <td>{a.message}</td>
                <td className="subtitle">{a.probable_cause ?? "—"}</td>
                <td>{a.status}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {a.status === "open" && (
                    <button className="btn" style={{ padding: "4px 10px", fontSize: 12, marginRight: 6 }} onClick={() => setStatus(a.id, "acked")}>
                      Acknowledge
                    </button>
                  )}
                  {a.status !== "resolved" && (
                    <button className="btn" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setStatus(a.id, "resolved")}>
                      Resolve
                    </button>
                  )}
                  {a.status === "resolved" && (
                    <button className="btn" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setStatus(a.id, "open")}>
                      Reopen
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {visible.length === 0 && <tr><td colSpan={8} className="subtitle">No alerts here — that&apos;s a good sign.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
