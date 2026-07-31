import { useAdminData, fmtTime } from "./AdminData";
import { BmBanner } from "./shared";

// The gateway ledger, spread out: banner (same semantics the old page had),
// the 7 stat chips, per-endpoint counters, and the recent calls/errors rings.

const BmGateway = () => {
  const { bm } = useAdminData();
  const counters = bm ? Object.entries(bm.counters) : [];

  return (
    <>
      <BmBanner bm={bm} />
      {bm && (
        <div className="chip-row">
          <span className="chip">
            budget {bm.config.maxRpm}/min · burst {bm.config.burst}
          </span>
          <span className="chip">last min {bm.upstreamLastMin}</span>
          <span className="chip">last hour {bm.upstreamLastHour}</span>
          <span className="chip">
            cache {bm.cache.hits}/{bm.cache.hits + bm.cache.misses} hits · {bm.cache.size} entries
          </span>
          <span className="chip">
            queued {bm.limiter.queued.interactive + bm.limiter.queued.background}
          </span>
          <span className="chip">breaker trips {bm.breaker.trips}</span>
          <span className="chip">token {bm.config.hasToken ? "set" : "MISSING"}</span>
        </div>
      )}

      {bm && (
        <div className="admin-2col">
          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">Per endpoint</h2>
              <span className="panel-meta">
                since gateway start · up {Math.floor(bm.uptimeSec / 3600)}h{" "}
                {Math.floor((bm.uptimeSec % 3600) / 60)}m
              </span>
            </div>
            <table className="data-table dense">
              <thead>
                <tr>
                  <th>endpoint</th>
                  <th className="num">1m</th>
                  <th className="num">1h</th>
                  <th className="num">total</th>
                  <th className="num">cache</th>
                  <th className="num">blocked</th>
                  <th className="num">errors</th>
                </tr>
              </thead>
              <tbody>
                {counters.length === 0 && (
                  <tr>
                    <td colSpan={7} className="admin-empty">
                      no traffic yet
                    </td>
                  </tr>
                )}
                {counters.map(([family, c]) => (
                  <tr key={family}>
                    <td>{family}</td>
                    <td className="num">{c.upstreamLastMin}</td>
                    <td className="num">{c.upstreamLastHour}</td>
                    <td className="num">{c.upstreamTotal}</td>
                    <td className="num">{c.cacheHits}</td>
                    <td className={`num${c.blocked ? " admin-num-warn" : ""}`}>{c.blocked}</td>
                    <td className={`num${c.errors ? " admin-num-warn" : ""}`}>{c.errors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="admin-note">
              /players/search and /match were removed as unused budget drains — roster + profile
              reads are the whole surface
            </p>
          </section>

          <div className="admin-col">
            <section className="panel">
              <div className="panel-head">
                <h2 className="panel-title">Recent upstream calls</h2>
                <span className="panel-meta">newest first</span>
              </div>
              {bm.recentCalls.length === 0 && (
                <p className="empty-note">none, nothing has left for BattleMetrics</p>
              )}
              {bm.recentCalls.slice(0, 10).map((c, i) => (
                <div key={i} className="admin-call-row">
                  <span className="admin-err-time">{fmtTime(c.ts)}</span>
                  <span className="admin-call-path" title={c.path}>
                    {c.path}
                  </span>
                  <span className={`admin-call-status${c.status >= 400 ? " bad" : ""}`}>
                    {c.status}
                  </span>
                  <span className="admin-call-ms">{c.ms}ms</span>
                </div>
              ))}
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2 className="panel-title">Recent errors</h2>
                <span className="panel-meta">{bm.breaker.trips} breaker trips since start</span>
              </div>
              {bm.recentErrors.length === 0 && (
                <p className="empty-note">none — the upstream has been clean</p>
              )}
              {bm.recentErrors.slice(0, 8).map((e, i) => (
                <div key={i} className="admin-bmerr-row">
                  <span className="admin-err-time">{fmtTime(e.ts)}</span>
                  <span className="admin-bmerr-kind">{e.kind ?? e.status ?? "?"}</span>
                  <span className="admin-bmerr-detail">{e.detail ?? e.path ?? ""}</span>
                </div>
              ))}
            </section>
          </div>
        </div>
      )}
    </>
  );
};

export default BmGateway;
