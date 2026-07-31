import { BmStats, GrantableAuthority } from "../../services/adminService";

// Pieces shared by more than one admin screen — ported from the old
// single-page Admin.tsx so the semantics carry over exactly.

export const StateDot = ({ on, labels }: { on: boolean; labels: [string, string] }) => (
  <span className={`status-ind ${on ? "on" : "off"}`}>
    <span className="status-dot" />
    {on ? labels[0] : labels[1]}
  </span>
);

export const fmtUntil = (ts?: number | null) =>
  ts ? new Date(ts).toLocaleString() : "no expiry (config)";

// The BM gateway banner: what is this host doing to BattleMetrics right now?
// Keeps every current variant: healthy / blocked / ip-ban / disabled / no-token.
export const BmBanner = ({ bm }: { bm: BmStats | null }) => {
  if (!bm) return <div className="admin-banner warn">bm-gateway unreachable</div>;
  const b = bm.breaker;
  if (!b.blocked)
    return (
      <div className="admin-banner ok">
        BattleMetrics upstream healthy, {bm.upstreamLastMin}/{bm.config.maxRpm} req in the
        last minute, {bm.upstreamLastHour} in the last hour
      </div>
    );
  const label =
    b.kind === "ip-ban"
      ? `IP-BANNED by BattleMetrics until ${fmtUntil(b.until)}`
      : b.kind === "disabled"
        ? "Gateway disabled by config (BM_DISABLED), zero upstream calls"
        : b.kind === "no-token"
          ? "No BattleMetrics token configured, zero upstream calls"
          : `Blocked (${b.kind}) until ${fmtUntil(b.until)}`;
  const cls = b.kind === "ip-ban" ? "err" : "warn";
  return (
    <div className={`admin-banner ${cls}`}>
      {label}
      {b.detail ? `, ${b.detail}` : ""}
    </div>
  );
};

// Authorities that exist but are never handed out from here. The backend refuses
// to grant or revoke either (Authorities.GRANTABLE), so they render as facts
// about an account rather than as controls — and they DO render, because a role
// list that quietly omits the most privileged entry is worse than no list.
export type FixedRole = { label: string; title: string };

export const FIXED_ROLES: Record<string, FixedRole> = {
  owner: {
    label: "Owner",
    title: "Can grant and revoke roles. Set by OWNER_USERS in the deployment, not from here.",
  },
  service: {
    label: "Service",
    title: "The bot service's own account. Not a person, and not editable.",
  },
};

// hasOwnProperty, not `in`: authority strings come out of the database, and `in`
// would report a hand-written one called "constructor" or "toString" as a known
// fixed role and lock the whole row.
export const fixedRole = (name: string): FixedRole | null =>
  Object.prototype.hasOwnProperty.call(FIXED_ROLES, name) ? FIXED_ROLES[name] : null;

// Everything an account holds that is not one of the toggles: owner, service,
// and any legacy string predating the allowlist. All of it is shown and none of
// it is editable — a row that silently drops what it doesn't recognise can hide
// the most privileged grant on the account.
export const otherRoles = (held: string[], grantable: GrantableAuthority[]): FixedRole[] =>
  held
    .filter((a) => !grantable.some((g) => g.name === a))
    .map(
      (a) =>
        fixedRole(a) ?? { label: a, title: `Legacy authority, not managed from this panel.` },
    );
