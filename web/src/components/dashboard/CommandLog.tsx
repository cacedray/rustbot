import React, { useEffect, useRef, useState } from "react";
import { TOKEN } from "../../types";
import { DashboardChatRow, sendTeamChat } from "../../services/dashboardService";

// Command Log panel (design handoff): mono chat rows (time · sender ·
// message, "!" commands in amber, bot lines muted) + input bar with the
// accent SEND button. Rows ride the 2s /ws envelope (newest first) — a sent
// line appears once the bot's transcript row makes the round trip.

const SHOW_ROWS = 30;

interface CommandLogProps {
  rows: DashboardChatRow[] | null;
  botId: string;
  token: TOKEN;
  disabled: boolean;
}

const fmtRowTime = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

const CommandLog: React.FC<CommandLogProps> = ({ rows, botId, token, disabled }) => {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastRowId = rows && rows.length > 0 ? rows[0].id : null;

  // Keep the feed pinned to the newest line as rows arrive.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastRowId]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || disabled) return;
    setSending(true);
    const ok = await sendTeamChat(botId, text, token);
    setSending(false);
    if (ok) setDraft("");
  };

  // Envelope order is newest-first; the log reads top-down chronologically.
  const shown = rows ? [...rows.slice(0, SHOW_ROWS)].reverse() : null;

  return (
    <>
      {!shown ? (
        <p className="empty-note">waiting for the chat feed…</p>
      ) : shown.length === 0 ? (
        <p className="empty-note">
          Nothing logged yet — team chat and bot replies show up here.
        </p>
      ) : (
        <div className="lv-chat-rows" ref={scrollRef}>
          {shown.map((r) => (
            <div key={r.id} className="lv-chat-row">
              <span className="lv-chat-time">{fmtRowTime(r.createdAt)}</span>
              <span className={`lv-chat-player${r.kind === "bot" || r.kind === "system" ? " bot" : ""}`}>
                {r.kind === "bot" ? "BOT" : r.kind === "system" ? "SYS" : (r.sender ?? "—")}
              </span>
              <span
                className={`lv-chat-resp${r.message.startsWith("!") ? " cmd" : ""}${
                  r.kind === "bot" ? "" : " player-msg"
                }`}
              >
                {r.message}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="lv-chat-input">
        <input
          type="text"
          placeholder="Send to team chat… commands start with !"
          aria-label="Send to team chat"
          value={draft}
          disabled={disabled || sending}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") send();
          }}
        />
        <button
          type="button"
          className="lv-send-btn"
          disabled={disabled || sending || !draft.trim()}
          onClick={send}
        >
          SEND
        </button>
      </div>
    </>
  );
};

export default CommandLog;
