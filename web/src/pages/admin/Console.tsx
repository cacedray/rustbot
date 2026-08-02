import { useEffect, useRef, useState } from "react";
import { useAuth } from "../../context/AuthContext";
import {
  ConsoleSnapshot,
  ConsoleSource,
  getAdminConsole,
} from "../../services/adminService";

// Live console viewer: the tail of each service's console (Backend / Node-bot /
// Web) with error/warn badges per tab. Behavior unchanged from the old
// /admin/console page — it keeps its OWN fast poll (4s, 400 lines); the admin
// layout's shared 10s poll only reads the shallow counts for the sidebar badge.
const POLL_MS = 4000;
const LINES = 400;

const SOURCES: { key: ConsoleSource; label: string }[] = [
  { key: "backend", label: "Backend" },
  { key: "node", label: "Node-bot" },
  { key: "web", label: "Web" },
];

const fmtTime = (ts: number) => (ts ? new Date(ts).toLocaleTimeString() : "");

// warn and every nginx level above it count as "worth seeing" in errors-only mode.
const NOISY_LEVELS = new Set(["info", "debug", "notice"]);
const ERROR_LEVELS = new Set(["error", "crit", "alert", "emerg"]);

const Console = () => {
  const { token } = useAuth();
  const [active, setActive] = useState<ConsoleSource>("backend");
  const [snaps, setSnaps] = useState<Partial<Record<ConsoleSource, ConsoleSnapshot | null>>>({});
  const [errorsOnly, setErrorsOnly] = useState(false);
  // Web tab only. Off by default: nearly every line nginx writes is a successful
  // asset fetch or API call — this panel's own 10s poll included — and a console
  // that shows those is one nobody reads. Errors and page loads always survive.
  const [showRoutine, setShowRoutine] = useState(false);
  const [paused, setPaused] = useState(false);
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  // Stick to the bottom like a terminal — until the user scrolls up to read.
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    let live = true;
    const poll = async () => {
      const [backend, node, web] = await Promise.all(
        SOURCES.map((s) => getAdminConsole(s.key, token, LINES, s.key === "web" && showRoutine)),
      );
      if (!live) return;
      setSnaps({ backend, node, web });
      setLastRefresh(Date.now());
    };
    poll();
    const timer = setInterval(() => {
      if (!paused) poll();
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paused, showRoutine]);

  // After every render with new lines: keep the view glued to the tail unless
  // the user has scrolled up (reading history beats following).
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  });

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const snap = snaps[active];
  const allLines = snap?.lines ?? [];
  const lines = errorsOnly ? allLines.filter((l) => !NOISY_LEVELS.has(l.level)) : allLines;

  // Tab badges count error/warn lines in the FETCHED buffer — exactly the rows
  // the errors-only toggle will show — never the snapshot's counts, which for
  // backend/node are cumulative since process start. A badge saying "9" over a
  // filter view saying "nothing here" is the mismatch this replaces; the
  // since-start totals still show in the chip row, labeled as such.
  const badge = (s: ConsoleSource) => {
    const ls = snaps[s]?.lines ?? [];
    const errors = ls.filter((l) => ERROR_LEVELS.has(l.level)).length;
    const warns = ls.filter((l) => l.level === "warn").length;
    if (errors === 0 && warns === 0) return null;
    return (
      <span className={`console-tab-badge ${errors > 0 ? "err" : "warn"}`}>
        {errors > 0 ? errors : warns}
      </span>
    );
  };

  return (
    <section className="panel">
      <div className="panel-head console-head">
        <div className="console-tabs">
          {SOURCES.map((s) => (
            <button
              key={s.key}
              className={`console-tab ${active === s.key ? "active" : ""}`}
              onClick={() => {
                setActive(s.key);
                stickRef.current = true;
              }}
            >
              {s.label}
              {badge(s.key)}
            </button>
          ))}
        </div>
        <div className="console-controls">
          <span className="admin-refresh">
            {paused ? "paused" : lastRefresh ? `updated ${fmtTime(lastRefresh)}` : "loading…"}
          </span>
          <label className="console-toggle">
            <input
              type="checkbox"
              checked={errorsOnly}
              onChange={(e) => setErrorsOnly(e.target.checked)}
            />
            errors &amp; warnings only
          </label>
          {active === "web" && (
            <label className="console-toggle">
              <input
                type="checkbox"
                checked={showRoutine}
                onChange={(e) => setShowRoutine(e.target.checked)}
              />
              show routine requests
            </label>
          )}
          <button className="ghost-btn" onClick={() => setPaused((p) => !p)}>
            {paused ? "Resume" : "Pause"}
          </button>
        </div>
      </div>

      {snap?.counts && (
        <div className="admin-body">
          <div className="chip-row">
            <span className="chip">
              {snap.counts.error} errors · {snap.counts.warn} warnings
              {active === "web" ? " (visible tail)" : " (since start)"}
            </span>
            <span className="chip">{allLines.length} lines buffered</span>
            {snap.note && <span className="chip">{snap.note}</span>}
          </div>
        </div>
      )}

      {snap === undefined || snap === null ? (
        <p className="empty-note">loading console…</p>
      ) : !snap.available ? (
        <p className="empty-note">{snap.note || "This console isn't available right now."}</p>
      ) : lines.length === 0 ? (
        <p className="empty-note">
          {errorsOnly ? "No errors or warnings in the buffer. Good." : "Nothing logged yet."}
        </p>
      ) : (
        <div className="console-wrap" ref={scrollRef} onScroll={onScroll}>
          {lines.map((l, i) => (
            <div key={i} className={`console-line lvl-${l.level}`}>
              <span className="console-ts">{fmtTime(l.ts)}</span>
              <span className="console-lvl">{l.level}</span>
              <span className="console-text">{l.text}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};

export default Console;
