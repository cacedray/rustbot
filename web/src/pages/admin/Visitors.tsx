import { useEffect, useState } from "react";
import { useAuth } from "../../context/AuthContext";
import { getVisitorSummary, VisitorSummary } from "../../services/adminService";

// Who came to the site, what they clicked, and how many never tried to sign in.
// Folded on demand from the JSONL day files the public beacon writes — this page
// is a reader, the raw files stay the source of truth and can be pulled off the
// box for any analysis this screen does not do.

const WINDOWS = [1, 7, 30];

const fmtWhen = (ts: number) => (ts ? new Date(ts).toLocaleString() : "-");
const pct = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%";

const Visitors = () => {
  const { token } = useAuth();
  const [days, setDays] = useState(7);
  const [data, setData] = useState<VisitorSummary | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    setLoading(true);
    getVisitorSummary(token, days).then((res) => {
      if (!live) return;
      setData(res);
      setLoading(false);
    });
    return () => {
      live = false;
    };
  }, [token, days]);

  if (loading && !data) return <p className="empty-note">reading the visitor log…</p>;
  if (!data?.available) {
    return (
      <p className="empty-note">
        {data?.note || "Visitor collection is off on this stack."}
      </p>
    );
  }

  const visitors = data.visitors ?? 0;
  const bars = data.perDay ?? [];
  const busiest = Math.max(1, ...bars.map((d) => d.visitors));

  return (
    <>
      <div className="chip-row">
        {WINDOWS.map((w) => (
          <button
            key={w}
            className={`ghost-btn ${days === w ? "active" : ""}`}
            onClick={() => setDays(w)}
          >
            {w === 1 ? "today" : `${w} days`}
          </button>
        ))}
        <span className="chip">{data.events ?? 0} events recorded</span>
      </div>

      <div className="chip-row">
        <span className="chip">{visitors} visitors</span>
        <span className="chip">
          {data.anonymous ?? 0} anonymous ({pct(data.anonymous ?? 0, visitors)})
        </span>
        <span className="chip">
          {data.loggedIn ?? 0} signed in ({pct(data.loggedIn ?? 0, visitors)})
        </span>
        {/* The number this whole feature was built to produce. */}
        <span className="chip">
          {data.neverTriedLogin ?? 0} never tried to sign in (
          {pct(data.neverTriedLogin ?? 0, visitors)})
        </span>
        <span className="chip">{data.pageviews ?? 0} page views</span>
        <span className="chip">{data.clicks ?? 0} clicks</span>
      </div>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Visitors per day</h2>
          <span className="panel-meta">unique addresses, UTC days</span>
        </div>
        <table className="data-table dense">
          <thead>
            <tr>
              <th>day</th>
              <th className="num">visitors</th>
              <th className="num">events</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {bars.length === 0 && (
              <tr>
                <td colSpan={4} className="admin-empty">
                  nothing recorded yet
                </td>
              </tr>
            )}
            {bars.map((d) => (
              <tr key={d.day}>
                <td>{d.day}</td>
                <td className="num">{d.visitors}</td>
                <td className="num">{d.events}</td>
                <td>
                  <div
                    className="visitor-bar"
                    style={{ width: `${Math.round((d.visitors / busiest) * 100)}%` }}
                    aria-hidden="true"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <div className="admin-2col">
        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Most visited pages</h2>
          </div>
          <table className="data-table dense">
            <tbody>
              {(data.topPages ?? []).length === 0 && (
                <tr>
                  <td colSpan={2} className="admin-empty">
                    no page views yet
                  </td>
                </tr>
              )}
              {(data.topPages ?? []).map((p) => (
                <tr key={p.name}>
                  <td>{p.name}</td>
                  <td className="num">{p.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Most clicked</h2>
            <span className="panel-meta">button or link text</span>
          </div>
          <table className="data-table dense">
            <tbody>
              {(data.topClicks ?? []).length === 0 && (
                <tr>
                  <td colSpan={2} className="admin-empty">
                    no clicks yet
                  </td>
                </tr>
              )}
              {(data.topClicks ?? []).map((c) => (
                <tr key={c.name}>
                  <td>{c.name}</td>
                  <td className="num">{c.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Recent visitors</h2>
          <span className="panel-meta">newest first, 40 shown</span>
        </div>
        <table className="data-table dense">
          <thead>
            <tr>
              <th>address</th>
              <th>account</th>
              <th className="num">views</th>
              <th className="num">clicks</th>
              <th className="num">pages</th>
              <th>first seen</th>
              <th>last seen</th>
            </tr>
          </thead>
          <tbody>
            {(data.recentVisitors ?? []).length === 0 && (
              <tr>
                <td colSpan={7} className="admin-empty">
                  nobody yet
                </td>
              </tr>
            )}
            {(data.recentVisitors ?? []).map((v) => (
              <tr key={v.ip}>
                <td className="mono">{v.ip}</td>
                <td>{v.user || <span className="muted">anonymous</span>}</td>
                <td className="num">{v.pageviews}</td>
                <td className="num">{v.clicks}</td>
                <td className="num">{v.pages}</td>
                <td>{fmtWhen(v.firstSeen)}</td>
                <td>{fmtWhen(v.lastSeen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
};

export default Visitors;
