import { useState } from "react";
import { useAuth } from "../../context/AuthContext";
import { setUserAuthority } from "../../services/adminService";
import { generateRegistrationToken } from "../../services/botservices";
import { inviteLink } from "../../services/invite";
import { copyText } from "../../utils/clipboard";
import { useAdminData, fmtDuration } from "./AdminData";
import { StateDot, fixedRole, otherRoles } from "./shared";

// Accounts: invite-only onboarding on top, then every account with its bot
// count, status and roles. The role-chip rules are ported exactly from the old
// panel — owner/service dashed+locked, admin implies invites, owner-only edits,
// and the backend's refusal text shown verbatim.

const NEW_ACCOUNT_MS = 7 * 24 * 60 * 60 * 1000;

const Users = () => {
  const { token, isOwner } = useAuth();
  const { overview, refresh } = useAdminData();
  const [authCode, setAuthCode] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  // "<username>:<authority>" of the role toggle currently in flight.
  const [roleBusy, setRoleBusy] = useState<string | null>(null);
  const [roleError, setRoleError] = useState<string | null>(null);

  // Mint a one-time registration code. Each click is a NEW code — the old one
  // stays valid until it's used or expires, so handing out two is fine.
  const mintAuthCode = async () => {
    setMinting(true);
    setCodeError(null);
    setCodeCopied(false);
    const code = await generateRegistrationToken(token);
    if (code) setAuthCode(code);
    else setCodeError("could not mint a code, check the backend");
    setMinting(false);
  };

  // What lands on the clipboard is the LINK, not the bare code: it carries the
  // code through the Steam round trip. The chip still shows the code, because
  // that is what identifies this invite in the audit log.
  const copyAuthCode = async () => {
    if (!authCode) return;
    setCodeCopied(await copyText(inviteLink(authCode)));
  };

  const setRole = async (username: string, authority: string, value: boolean) => {
    const key = `${username}:${authority}`;
    setRoleBusy(key);
    setRoleError(null);
    const result = await setUserAuthority(username, authority, value, token);
    if (!result.ok) setRoleError(result.error);
    await refresh();
    setRoleBusy(null);
  };

  const roles = overview?.grantableAuthorities ?? [];
  const users = overview?.users ?? [];
  const disabledCount = users.filter((u) => !u.enabled).length;

  const newNote = (createdAt?: string): string | null => {
    if (!createdAt) return null;
    const age = Date.now() - Date.parse(createdAt);
    if (!(age >= 0) || age > NEW_ACCOUNT_MS) return null;
    return `new · ${fmtDuration(age)}`;
  };

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Onboarding</h2>
          <span className="panel-meta">registration is invite-only</span>
        </div>
        <div className="admin-body">
          <div className="chip-row">
            <button className="ghost-btn" onClick={mintAuthCode} disabled={minting}>
              {minting ? "Minting…" : "New invite code"}
            </button>
            {authCode && (
              <button className="chip code-chip" title="Click to copy the invite link" onClick={copyAuthCode}>
                {authCode}
              </button>
            )}
            <span className="panel-meta">
              {authCode
                ? codeCopied
                  ? "invite LINK copied ✓"
                  : "click the code to copy the invite link · one use · expires in 24h"
                : codeError || "mints a one-use sign-up link — registration is invite-only"}
            </span>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Users</h2>
          <span className="panel-meta">
            {overview ? `${users.length} accounts · ${disabledCount} disabled` : "—"}
          </span>
        </div>
        {!overview ? (
          <p className="empty-note">Backend overview unavailable.</p>
        ) : (
          <>
            <table className="data-table dense">
              <thead>
                <tr>
                  <th>username</th>
                  <th className="num">bots</th>
                  <th>status</th>
                  <th>roles</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const others = otherRoles(u.authorities, roles);
                  // Owner and the service account are off-limits as targets —
                  // the backend refuses either, so offering the buttons would
                  // only produce a 403 to explain away. A legacy authority is
                  // NOT a lock: that account's real roles stay editable.
                  const locked = u.authorities.some((a) => fixedRole(a) !== null);
                  const note = !u.enabled ? "disabled" : newNote(u.createdAt);
                  return (
                    <tr key={u.id}>
                      <td>
                        {u.username}
                        {note && <span className="role-note">{note}</span>}
                      </td>
                      <td className="num">
                        {overview.bots.filter((b) => b.ownerName === u.username).length}
                      </td>
                      <td>
                        <StateDot on={u.enabled} labels={["active", "disabled"]} />
                      </td>
                      <td>
                        <div className="role-chips">
                          {others.map((r) => (
                            <span key={r.label} className="role-chip on fixed" title={r.title}>
                              {r.label}
                            </span>
                          ))}
                          {roles.map((role) => {
                            const held = u.authorities.includes(role.name);
                            // Admin carries every operator permission implicitly
                            // (backend AuthUtils.hasAuthOrAdmin), so rendering
                            // "Invites" as off next to an admin who can already
                            // mint codes would simply be wrong.
                            const implied =
                              !held && role.name !== "admin" && u.authorities.includes("admin");
                            const key = `${u.username}:${role.name}`;
                            const editable = isOwner && !locked && !implied;
                            return (
                              <button
                                key={role.name}
                                type="button"
                                className={`role-chip${held || implied ? " on" : ""}${editable ? "" : " fixed"}`}
                                disabled={!editable || roleBusy === key}
                                title={
                                  implied
                                    ? `${role.description} (already covered by Admin)`
                                    : role.description
                                }
                                onClick={() => setRole(u.username, role.name, !held)}
                              >
                                {roleBusy === key ? "…" : role.label}
                              </button>
                            );
                          })}
                          {!others.length && !roles.length && <span className="role-note">—</span>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="admin-body">
              <span className={`panel-meta${roleError ? " err" : ""}`}>
                {roleError ??
                  (isOwner
                    ? "click a role to grant or revoke it · takes effect on their next request"
                    : "roles are read-only here — only the owner account can change them")}
              </span>
            </div>
          </>
        )}
      </section>
    </>
  );
};

export default Users;
