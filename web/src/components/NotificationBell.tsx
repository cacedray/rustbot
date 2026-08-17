import React, { useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import {
  NotificationPush,
  subscribeNotifications,
  unsubscribeNotifications,
} from "../backendConnection/websocket";
import {
  NotificationRow,
  acceptFriendRequest,
  declineFriendRequest,
  getNotifications,
  markNotificationsRead,
} from "../services/friendService";

// The header bell: friend requests and accepts, on every logged-in page.
// Rows are persisted server-side; the /ws "notification" envelope only spares
// the badge a poll. Opening the dropdown marks everything read. Same
// dropdown mechanics as the admin AlertsButton (click-outside + Escape).

// FriendsPanel refreshes off this when a request is accepted from the bell.
export const FRIENDS_CHANGED_EVENT = "rustbot:friends-changed";
const announceFriendsChanged = () => window.dispatchEvent(new Event(FRIENDS_CHANGED_EVENT));

const fmtSince = (at: number) => {
  const mins = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

const lineFor = (n: NotificationRow): string => {
  switch (n.kind) {
    case "friend_request":
      return `${n.payload.from ?? "Someone"} sent you a friend request`;
    case "friend_accepted":
      return `${n.payload.by ?? "Someone"} accepted your friend request`;
    default:
      return n.kind;
  }
};

const NotificationBell: React.FC = () => {
  const { token } = useAuth();
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [rows, setRows] = useState<NotificationRow[]>([]);
  // Requests already answered from this dropdown (hide their buttons).
  const [handled, setHandled] = useState<Set<string>>(new Set());
  const wrapRef = useRef<HTMLDivElement>(null);

  const refresh = async () => {
    const data = await getNotifications(token);
    setUnread(data.unread);
    setRows(data.notifications);
  };

  useEffect(() => {
    if (!token) return;
    refresh();
    const onPush = (msg: NotificationPush) => {
      setUnread(msg.unread);
      setRows((prev) => [msg.notification, ...prev.filter((r) => r.id !== msg.notification.id)]);
    };
    subscribeNotifications(onPush);
    return () => unsubscribeNotifications(onPush);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // Close on any click outside the button+panel, and on Escape — the admin
  // alerts dropdown's exact mechanics.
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

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && unread > 0) {
      // Opening IS reading — the badge clears; the rows stay listed.
      setUnread(0);
      markNotificationsRead(token);
    }
  };

  const answer = async (n: NotificationRow, accept: boolean) => {
    const from = n.payload.from;
    if (!from) return;
    const ok = accept
      ? await acceptFriendRequest(from, token)
      : await declineFriendRequest(from, token);
    setHandled((prev) => new Set(prev).add(n.id));
    if (ok && accept) announceFriendsChanged();
  };

  if (!token) return null;

  return (
    <div className="hdr-bell" ref={wrapRef}>
      <button
        type="button"
        className="settings-gear ghost-btn"
        aria-label="Notifications"
        title="Notifications"
        onClick={toggle}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {unread > 0 && <span className="admin-alert-badge">{unread}</span>}
      </button>
      {open && (
        <div className="hdr-bell-pop">
          <div className="panel-head">
            <h2 className="panel-title">Notifications</h2>
          </div>
          {rows.map((n) => (
            <div key={n.id} className="hdr-bell-row">
              <span className="hdr-bell-body">
                <span className="hdr-bell-text">{lineFor(n)}</span>
                {n.kind === "friend_request" && !handled.has(n.id) && (
                  <span className="hdr-bell-acts">
                    <button type="button" className="ghost-btn" onClick={() => answer(n, true)}>
                      Accept
                    </button>
                    <button type="button" className="ghost-btn" onClick={() => answer(n, false)}>
                      Decline
                    </button>
                  </span>
                )}
              </span>
              <span className="hdr-bell-time">{fmtSince(n.createdAt)}</span>
            </div>
          ))}
          {rows.length === 0 && <p className="empty-note">Nothing yet.</p>}
        </div>
      )}
    </div>
  );
};

export default NotificationBell;
