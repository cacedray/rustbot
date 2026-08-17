import React, { useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import {
  FriendRow,
  StandingRow,
  getFriends,
  getStandingList,
  sendFriendRequest,
  setStanding,
  unfriend,
} from "../services/friendService";
import { FRIENDS_CHANGED_EVENT } from "./NotificationBell";
import ConfirmDialog from "./ConfirmDialog";
import { fmtDuration } from "../utils/mapMath";

// Friends panel for the dashboard's left rail: who is around (honest presence
// — on the live team of a bot we watch, never "online in Rust"), plus the
// quieter per-row standing setting (none / trusted / officer) that drives the
// in-game command roles. Bare !trust'ed steamIds without an account share the
// same fold below the friends.
//
// Standing chips follow the admin role-chip idiom: TRUST and OFFICER per row,
// filled when held, click to flip. Clicking TRUST off drops both.

const POLL_MS = 30_000;

const FriendsPanel: React.FC = () => {
  const { token } = useAuth();
  const [friends, setFriends] = useState<FriendRow[]>([]);
  const [standing, setStandingRows] = useState<StandingRow[]>([]);
  const [input, setInput] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmUnfriend, setConfirmUnfriend] = useState<string | null>(null);

  const refresh = async () => {
    const [f, s] = await Promise.all([getFriends(token), getStandingList(token)]);
    setFriends(f);
    setStandingRows(s);
  };

  useEffect(() => {
    if (!token) return;
    refresh();
    const t = setInterval(refresh, POLL_MS);
    // The bell's Accept lands here without waiting out the poll.
    const onChanged = () => refresh();
    window.addEventListener(FRIENDS_CHANGED_EVENT, onChanged);
    return () => {
      clearInterval(t);
      window.removeEventListener(FRIENDS_CHANGED_EVENT, onChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const request = async () => {
    const name = input.trim();
    if (!name || busy) return;
    setBusy(true);
    const refusal = await sendFriendRequest(name, token);
    setBusy(false);
    setNote(refusal ?? "Request sent.");
    if (!refusal) setInput("");
    refresh();
  };

  const flip = async (steamId: string, next: "trusted" | "officer" | null) => {
    if (busy) return;
    setBusy(true);
    await setStanding(steamId, next, token);
    setBusy(false);
    refresh();
  };

  const doUnfriend = async () => {
    if (!confirmUnfriend || busy) return;
    setBusy(true);
    const ok = await unfriend(confirmUnfriend, token);
    setBusy(false);
    if (ok) setConfirmUnfriend(null);
    refresh();
  };

  // Standing chips shared by both folds.
  const chips = (steamId: string | null, current: "trusted" | "officer" | null) => {
    if (!steamId) return null;
    const trusted = current === "trusted" || current === "officer";
    const officer = current === "officer";
    return (
      <span className="fr-chips">
        <button
          type="button"
          className={`fr-chip${trusted ? " on" : ""}`}
          title={
            trusted
              ? "Trusted: bot commands on every server you run. Click to revoke."
              : "Trust: bot commands on every server you run (survives wipes)."
          }
          onClick={() => flip(steamId, trusted ? null : "trusted")}
        >
          TRUST
        </button>
        <button
          type="button"
          className={`fr-chip${officer ? " on" : ""}`}
          title={
            officer
              ? "Officer: may !auth teammates and start/stop your bots. Click to drop to trusted."
              : "Officer: may !auth teammates for the wipe and start/stop your bots."
          }
          onClick={() => flip(steamId, officer ? "trusted" : "officer")}
        >
          OFFICER
        </button>
      </span>
    );
  };

  // Online friends first, then alphabetical.
  const sorted = [...friends].sort((a, b) =>
    !!b.presence === !!a.presence
      ? a.username.localeCompare(b.username)
      : b.presence
        ? 1
        : -1,
  );
  // Bare standing ids: no account, or an account that is not a friend — the
  // !trust'ed strangers. Friend rows already carry their own chips above.
  const friendSteamIds = new Set(friends.map((f) => f.steamId).filter(Boolean));
  const bare = standing.filter((row) => !friendSteamIds.has(row.steamId));

  return (
    <section className="panel fr-panel">
      <div className="panel-head">
        <span className="panel-title">Friends</span>
        <span className="panel-meta">
          {friends.filter((f) => f.presence).length}/{friends.length} on
        </span>
      </div>

      {sorted.length === 0 && (
        <p className="empty-note">No friends yet. Add someone by username below.</p>
      )}
      {sorted.map((f) => (
        <div key={f.username} className={`fr-row${f.presence ? " on" : ""}`}>
          {f.avatarUrl ? (
            <img className="fr-avatar" src={f.avatarUrl} alt="" />
          ) : (
            <span className="fr-avatar fr-avatar-blank" />
          )}
          <span className="fr-body">
            <span className="fr-name" title={f.steamId ?? undefined}>
              {f.username}
            </span>
            <span className="fr-sub">
              {f.presence
                ? `${f.presence.serverName ?? "on a watched server"} · ${fmtDuration(
                    Date.now() - f.presence.onlineSince,
                  )}`
                : "not on a watched server"}
            </span>
            {chips(f.steamId, f.standing)}
          </span>
          <button
            type="button"
            className="fr-x"
            aria-label={`unfriend ${f.username}`}
            title="Unfriend (their standing stays until you change it)"
            onClick={() => setConfirmUnfriend(f.username)}
          >
            ×
          </button>
        </div>
      ))}

      {bare.length > 0 && (
        <>
          <div className="fr-divider">TRUSTED IDS</div>
          {bare.map((row) => (
            <div key={row.steamId} className="fr-row">
              <span className="fr-avatar fr-avatar-blank" />
              <span className="fr-body">
                <span className="fr-name" title={row.steamId}>
                  {row.name || row.username || row.steamId}
                </span>
                {chips(row.steamId, row.standing)}
              </span>
            </div>
          ))}
        </>
      )}

      <form
        className="fr-add"
        onSubmit={(e) => {
          e.preventDefault();
          request();
        }}
      >
        <input
          value={input}
          placeholder="Add friend by username..."
          disabled={busy}
          onChange={(e) => {
            setInput(e.target.value);
            setNote(null);
          }}
        />
        <button type="submit" className="ghost-btn" disabled={busy || !input.trim()}>
          Add
        </button>
      </form>
      {note && <p className="fr-note">{note}</p>}

      {confirmUnfriend && (
        <ConfirmDialog
          title="Unfriend?"
          detail={`${confirmUnfriend} — they lose the shared dashboards, but any trust you granted stays until you change it here.`}
          confirmLabel="Unfriend"
          busy={busy}
          onConfirm={doUnfriend}
          onCancel={() => setConfirmUnfriend(null)}
        />
      )}
    </section>
  );
};

export default FriendsPanel;
