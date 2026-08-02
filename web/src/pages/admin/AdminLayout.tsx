import { useEffect, useMemo, useRef, useState } from "react";
import { Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";
import AppFooter from "../../components/AppFooter";
import AppHeader from "../../components/AppHeader";
import { useAuth } from "../../context/AuthContext";
import { AdminDataProvider, fmtSince, fmtTime, useAdminData } from "./AdminData";
import { CONSOLE_SOURCES, recentConsoleErrors } from "./alerts";

// The admin panel's shell: sidebar navigation with live metas, the alerts
// dropdown, and the shared 10s poll (AdminDataProvider) every screen reads.
// Screens render into <Outlet/>; the old one-long-scroll /admin is gone.

const SECTION_LABELS: [string, string][] = [
  ["/admin/bots", "bots"],
  ["/admin/servers", "servers"],
  ["/admin/bm", "bm gateway"],
  ["/admin/users", "users"],
  ["/admin/console", "consoles"],
];

const AlertsButton = () => {
  const { alerts, unreadCount, markAllRead } = useAdminData();
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const wrapRef = useRef<HTMLDivElement>(null);

  // Close on any click outside the button+panel, and on Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="admin-alerts" ref={wrapRef}>
      <button className="ghost-btn" onClick={() => setOpen((o) => !o)}>
        Alerts
        {unreadCount > 0 && <span className="admin-alert-badge">{unreadCount}</span>}
      </button>
      {open && (
        <div className="admin-alerts-pop">
          <div className="panel-head">
            <h2 className="panel-title">Alerts</h2>
            <span className="panel-meta">{unreadCount} unread</span>
          </div>
          {alerts.map((a) => (
            <button
              key={a.id}
              className="admin-alert-row"
              onClick={() => {
                setOpen(false);
                navigate(a.to);
              }}
            >
              <span className={`admin-alert-dot ${a.severity}`} />
              <span className="admin-alert-body">
                <span className="admin-alert-title">{a.title}</span>
                <span className="admin-alert-detail">{a.detail}</span>
              </span>
              <span className="admin-alert-time">{fmtSince(a.since)}</span>
            </button>
          ))}
          {alerts.length === 0 && <p className="empty-note">Nothing needs attention.</p>}
          <div className="admin-alerts-foot">
            <span className="panel-meta">discord propagation planned</span>
            <button className="ghost-btn" onClick={markAllRead}>
              Mark all read
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

const AdminShell = () => {
  const { overview, runtime, bm, consoles, lastRefresh, refresh, unreadCount } = useAdminData();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  // Hide the VIEWPORT scrollbar while the admin panel is open (scrolling keeps
  // working). On Windows the classic scrollbar occupies ~17px of layout, so the
  // tall screens (Overview, Bots) shifted the whole shell left relative to the
  // short ones — a jump on every sidebar click. The scrollbar belongs to the
  // document, not any element this component renders, so it has to be a class
  // toggled on <html>; scoping it here keeps the rest of the site untouched.
  useEffect(() => {
    document.documentElement.classList.add("admin-no-scrollbar");
    return () => document.documentElement.classList.remove("admin-no-scrollbar");
  }, []);

  const section = useMemo(() => {
    const hit = SECTION_LABELS.find(([prefix]) => pathname.startsWith(prefix));
    if (pathname.startsWith("/admin/bots/")) return "bots / detail";
    return hit ? hit[1] : "overview";
  }, [pathname]);

  const totalBots = overview?.bots.length ?? 0;
  const runningBots = overview?.runningCount ?? 0;
  const fullServers = (runtime?.servers ?? []).filter((s) => s.atCeiling).length;
  // Same last-hour, in-the-tail definition the console alert uses — the meta
  // and the alert must never disagree about whether something is wrong.
  const consoleErrors = CONSOLE_SOURCES.reduce(
    (n, s) => n + recentConsoleErrors(consoles[s], Date.now()).length,
    0,
  );
  const bmBlocked = !!bm?.breaker.blocked;

  // label · route · right-hand meta · meta tone
  const items: { label: string; to: string; meta: string; tone: string; active: boolean }[] = [
    {
      label: "Overview",
      to: "/admin",
      meta: unreadCount > 0 ? `${unreadCount} unread` : "ok",
      tone: unreadCount > 0 ? "warn" : "ok",
      active: pathname === "/admin",
    },
    {
      label: "Bots",
      to: "/admin/bots",
      meta: overview ? `${runningBots}/${totalBots}` : "—",
      tone: "",
      active: pathname.startsWith("/admin/bots"),
    },
    {
      label: "Servers",
      to: "/admin/servers",
      meta: fullServers ? `${fullServers} FULL` : String(runtime?.servers?.length ?? "—"),
      tone: fullServers ? "warn" : "",
      active: pathname.startsWith("/admin/servers"),
    },
    {
      label: "BM Gateway",
      to: "/admin/bm",
      meta: bm ? (bmBlocked ? "BLOCKED" : "ok") : "—",
      tone: bm ? (bmBlocked ? "err" : "ok") : "",
      active: pathname.startsWith("/admin/bm"),
    },
    {
      label: "Users",
      to: "/admin/users",
      meta: overview ? String(overview.users.length) : "—",
      tone: "",
      active: pathname.startsWith("/admin/users"),
    },
    {
      label: "Consoles",
      to: "/admin/console",
      meta: consoleErrors > 0 ? `${consoleErrors} err` : "quiet",
      tone: consoleErrors > 0 ? "err" : "",
      active: pathname.startsWith("/admin/console"),
    },
    {
      // No meta count here on purpose: it would mean folding the day files on
      // the layout's shared 10s poll, for a number nobody is watching second by
      // second. The page reads them when it is open.
      label: "Visitors",
      to: "/admin/visitors",
      meta: "",
      tone: "",
      active: pathname.startsWith("/admin/visitors"),
    },
  ];

  return (
    <div className="content">
      <AppHeader
        badge="Admin"
        identName="System admin"
        identSub={`admin / ${section}${lastRefresh ? ` · updated ${fmtTime(lastRefresh)}` : ""}`}
        actions={<AlertsButton />}
      />
      <main className="page-main wide admin-shell">
        <aside className="admin-side">
          {items.map((it) => (
            <button
              key={it.to}
              className={`admin-side-item${it.active ? " active" : ""}`}
              onClick={() => navigate(it.to)}
            >
              <span>{it.label}</span>
              <span className={`admin-side-meta ${it.tone}`}>{it.meta}</span>
            </button>
          ))}
          <div className="admin-side-fill" />
          <div className="admin-side-foot">
            <span>{lastRefresh ? `updated ${fmtTime(lastRefresh)}` : "loading…"}</span>
            <span>auto-refresh · 10s</span>
            <button className="ghost-btn" onClick={refresh}>
              Refresh now
            </button>
          </div>
        </aside>
        <div className="admin-content">
          <Outlet />
        </div>
      </main>
      <AppFooter />
    </div>
  );
};

const AdminLayout = () => {
  const { isSystemAdmin } = useAuth();
  // The same guard the old page had; the provider must not even start polling
  // admin endpoints for a non-admin.
  if (!isSystemAdmin) return <Navigate to="/dashboard" replace />;
  return (
    <AdminDataProvider>
      <AdminShell />
    </AdminDataProvider>
  );
};

export default AdminLayout;
