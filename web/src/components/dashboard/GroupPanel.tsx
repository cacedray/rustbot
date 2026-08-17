import React, { useState } from "react";
import { TOKEN } from "../../types";
import {
  AddMemberResult,
  DashboardGroup,
  addGroupMember,
  deleteGroup,
  removeGroupMember,
} from "../../services/dashboardService";
import ConfirmDialog from "../ConfirmDialog";

// Member editor for a clicked group marker, top-left over the map. The member
// list renders from the LIVE snapshot group (2s pushes carry the roster-poll
// online flags for free); actions round-trip web → backend → node-bot, which
// owns every BattleMetrics lookup via bm-gateway. An added member appears
// with the next push — the status line bridges the gap.

interface GroupPanelProps {
  botId: string;
  token: TOKEN;
  group: DashboardGroup | null; // null = deleted elsewhere / cleared by a wipe
  onClose: () => void;
  // Viewer lacks input rights (role ACL) or the bot is unreachable — the
  // panel stays readable, its actions disable (read-only, not broken).
  disabled?: boolean;
}

const noteFor = (r: AddMemberResult): string => {
  switch (r.status) {
    case "added":
      return `added ${r.member?.name ?? "player"}`;
    case "exists":
      return `${r.member?.name ?? "player"} is already in the group`;
    case "candidates":
      return "several online players match, pick one:";
    case "not-online":
      return "no one online by that name, offline players need their BM id";
    case "not-found":
      return "no BattleMetrics player with that id";
    case "blocked":
      return r.detail || "BattleMetrics is blocked right now, try again later";
    case "no-bm-server":
      return "server not found on BattleMetrics, can't look up players";
    case "no-group":
      return "this group no longer exists";
    case "group-full":
      return `this group is full (${r.limit ?? "max"} players), remove someone first`;
    default:
      return "lookup failed, try again";
  }
};

const GroupPanel: React.FC<GroupPanelProps> = ({ botId, token, group, onClose, disabled }) => {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = busy || !!disabled;
  const [note, setNote] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<{ id: string; name: string }[] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!group) {
    return (
      <div className="lv-map-panel">
        <div className="lv-map-panel-head">
          <span className="lv-map-panel-title">Group</span>
          <button type="button" className="lv-map-panel-close" aria-label="close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="lv-map-panel-body">
          <p className="lv-map-panel-note">this group no longer exists</p>
        </div>
      </div>
    );
  }

  const submit = async (query: string) => {
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    setCandidates(null);
    const result = await addGroupMember(botId, group.name, q, token);
    setBusy(false);
    setNote(noteFor(result));
    if (result.status === "candidates") {
      setCandidates(result.candidates ?? []);
    } else if (result.status === "added") {
      setInput("");
    }
  };

  const remove = async (bmId: string) => {
    if (busy) return;
    setBusy(true);
    await removeGroupMember(botId, group.name, bmId, token);
    setBusy(false);
    setNote(null);
  };

  // Confirmed through the app's own dialog (ConfirmDialog), not
  // window.confirm — browser chrome on top of the map looked broken.
  const del = async () => {
    if (busy) return;
    setBusy(true);
    const ok = await deleteGroup(botId, group.name, token);
    setBusy(false);
    setConfirmDelete(false);
    if (ok) onClose();
    else setNote("delete failed, try again");
  };

  const online = group.members.filter((m) => m.online).length;

  return (
    <div className="lv-map-panel">
      <div className="lv-map-panel-head">
        <span className="lv-map-panel-title">{group.name}</span>
        <span className="lv-map-panel-sub">
          {group.members.length ? `${online}/${group.members.length} online` : "empty"}
        </span>
        <button type="button" className="lv-map-panel-close" aria-label="close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="lv-map-panel-body">
        {group.members.map((m) => (
          <div key={m.bmId} className="lv-group-member">
            <span className={`lv-group-dot${m.online ? " on" : ""}`} />
            <span className="lv-group-name" title={`BM id ${m.bmId}`}>
              {m.name}
            </span>
            <button
              type="button"
              className="lv-map-panel-close"
              aria-label={`remove ${m.name}`}
              disabled={locked}
              onClick={() => remove(m.bmId)}
            >
              ×
            </button>
          </div>
        ))}
        {group.members.length === 0 && (
          <p className="lv-map-panel-note">nobody yet, add a player below</p>
        )}
        <form
          className="lv-group-add"
          onSubmit={(e) => {
            e.preventDefault();
            submit(input);
          }}
        >
          <input
            value={input}
            placeholder="BM id or online name"
            disabled={locked}
            onChange={(e) => setInput(e.target.value)}
          />
          <button type="submit" className="lv-send-btn" disabled={locked || !input.trim()}>
            Add
          </button>
        </form>
        {note && <p className="lv-map-panel-note">{note}</p>}
        {candidates &&
          candidates.map((c) => (
            <button
              key={c.id}
              type="button"
              className="lv-group-candidate"
              disabled={locked}
              onClick={() => submit(c.id)}
            >
              {c.name} <span className="lv-map-panel-sub">({c.id})</span>
            </button>
          ))}
        <button
          type="button"
          className="lv-group-delete"
          disabled={locked}
          onClick={() => setConfirmDelete(true)}
        >
          Delete group
        </button>
      </div>
      {confirmDelete && (
        <ConfirmDialog
          title="Delete this group?"
          detail={group.name}
          confirmLabel="Delete"
          busy={busy}
          onConfirm={del}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
};

export default GroupPanel;
