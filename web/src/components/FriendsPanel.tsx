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

// Friends panel per the friends-panel design handoff, option 1B: stays in the
// dashboard's left rail, widened to 360px, one bordered TILE per friend so two
// online rows never fuse. Each tile: avatar | dot + name over the presence
// line | the TRUST / ADMIN chips stacked on the right. Online tiles get the
// green tint and a left edge; presence stays honest ("on the live team of a
// bot we watch", never "online in Rust") - an offline friend just reads
// "offline", no sentence.
//
// "Admin" is this feature's name for the officer standing tier - a per-owner
// bot role (may !auth teammates, may start/stop the owner's bots). It has
// NOTHING to do with the site's admin authority; the backend field stays
// "officer", chat says !admin.
//
// Bare !trust'ed steamIds without an account (or without a friendship) share
// the fold below the friends, same tiles minus presence.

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

  // The stacked standing chips (handoff: TRUST over ADMIN, filled when held,
  // dashed when not). "admin" is the display name; the wire value stays
  // "officer".
  const chips = (steamId: string | null, current: "trusted" | "officer" | null) => {
    if (!steamId) return null;
    const trusted = current === "trusted" || current === "officer";
    const admin = current === "officer";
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
          className={`fr-chip${admin ? " on" : ""}`}
          title={
            admin
              ? "Admin: may !auth teammates and start/stop your bots. Click to drop to trusted."
              : "Admin: may !auth teammates for the wipe and start/stop your bots."
          }
          onClick={() => flip(steamId, admin ? "trusted" : "officer")}
        >
          ADMIN
        </button>
      </span>
    );
  };

  const avatar = (url: string | null, name: string) =>
    url ? (
      <img className="fr-avatar" src={url} alt="" />
    ) : (
      <span className="fr-avatar">{name.slice(0, 1).toUpperCase()}</span>
    );

  // Online friends first, then alphabetical (the handoff's ordering).
  const sorted = [...friends].sort((a, b) =>
    !!b.presence === !!a.presence
      ? a.username.localeCompare(b.username)
      : b.presence
        ? 1
        : -1,
  );
  const onCount = friends.filter((f) => f.presence).length;
  // Bare standing ids: no account, or an account that is not a friend — the
  // !trust'ed strangers. Friend tiles already carry their own chips above.
  const friendSteamIds = new Set(friends.map((f) => f.steamId).filter(Boolean));
  const bare = standing.filter((row) => !friendSteamIds.has(row.steamId));

  return (
    <section className="panel fr-panel">
      <div className="panel-head">
        <span className="panel-title">Friends</span>
        <span className={`fr-on-count${onCount ? " on" : ""}`}>
          <span className="fr-on-dot" />
          {onCount}/{friends.length}
        </span>
      </div>

      <div className="fr-tiles">
        {sorted.length === 0 && (
          <p className="empty-note">No friends yet. Add someone by username below.</p>
        )}
        {sorted.map((f) => (
          <div key={f.username} className={`fr-tile${f.presence ? " on" : ""}`}>
            {avatar(f.avatarUrl, f.username)}
            <span className="fr-name-row">
              <span className="fr-dot" />
              <span className="fr-name" title={f.steamId ?? undefined}>
                {f.username}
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
            </span>
            {chips(f.steamId, f.standing)}
            <span className="fr-where">
              <span className="fr-time">
                {f.presence ? fmtDuration(Date.now() - f.presence.onlineSince) : "offline"}
              </span>
              {f.presence && (
                <span className="fr-server">{f.presence.serverName ?? "watched server"}</span>
              )}
            </span>
          </div>
        ))}

        {bare.length > 0 && (
          <>
            <div className="fr-divider">TRUSTED IDS</div>
            {bare.map((row) => (
              <div key={row.steamId} className="fr-tile">
                {avatar(null, row.name || row.username || "?")}
                <span className="fr-name-row">
                  <span className="fr-name" title={row.steamId}>
                    {row.name || row.username || row.steamId}
                  </span>
                </span>
                {chips(row.steamId, row.standing)}
                <span className="fr-where" />
              </div>
            ))}
          </>
        )}
      </div>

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
          detail={`${confirmUnfriend} stays trusted until you change it here. The dashboard stays too while they are still trusted or admin.`}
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
