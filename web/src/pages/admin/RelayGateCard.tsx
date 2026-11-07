import { useState } from "react";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useAuth } from "../../context/AuthContext";
import {
  RelayGateEvent,
  rearmRelayGate,
  tripRelayGate,
} from "../../services/adminService";
import { fmtSince, fmtTime, useAdminData } from "./AdminData";

// The Rust+ relay dead switch (docs/rustplus-relay.md section 4), as one card.
//
// Tripped means node-bot sends ZERO requests to companion-rust.facepunch.com:
// no relay dials, no token refresh, no history reads. Relay bots sit in
// `relay_paused` and resume on re-arm. Re-arm is manual only, and that is this
// button: backend clears the Mongo state, then tells node.
//
// "Trip (test)" exists to prove the switch works end to end (the CRITICAL
// alert, the paused bots, the re-arm). It is a real trip.

const MAX_EVENTS = 10;

const eventTime = (e: RelayGateEvent) => e.at ?? e.ts ?? null;

const RelayGateCard = () => {
  const { token } = useAuth();
  const { relayGate, overview, refresh } = useAdminData();
  const [confirm, setConfirm] = useState<"rearm" | "trip" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const botName = (botId?: string) =>
    botId ? overview?.bots.find((b) => b.id === botId)?.name || botId : null;

  const run = async () => {
    if (!confirm) return;
    setBusy(true);
    setError(null);
    const result =
      confirm === "rearm"
        ? await rearmRelayGate(token)
        : await tripRelayGate("manual test trip from the admin panel", token);
    setBusy(false);
    setConfirm(null);
    if (!result.ok) setError(result.error);
    await refresh();
  };

  // Tripped if EITHER the stored record or the node says so: after a re-arm that
  // cleared Mongo but could not reach node, only the node is still tripped.
  const tripped = !!relayGate && (relayGate.tripped || !!relayGate.nodeTripped);
  const state = !relayGate ? "unknown" : tripped ? "tripped" : "open";
  const tone = !relayGate ? "muted" : tripped ? "err" : "ok";
  const events = [...(relayGate?.events ?? [])]
    .sort((a, b) => (eventTime(b) ?? 0) - (eventTime(a) ?? 0))
    .slice(0, MAX_EVENTS);

  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">Rust+ relay gate</h2>
        <span className="relay-gate-actions">
          <button
            type="button"
            className="ghost-btn"
            disabled={!tripped || busy}
            onClick={() => setConfirm("rearm")}
            title={tripped ? "Clear the trip and let relay bots dial again" : "The gate is not tripped"}
          >
            Re-arm
          </button>
          <button
            type="button"
            className="ghost-btn danger"
            disabled={!relayGate || tripped || busy}
            onClick={() => setConfirm("trip")}
            title="Trip the gate by hand to test the dead switch"
          >
            Trip (test)
          </button>
        </span>
      </div>

      <div className="relay-gate-body">
        <div className={`admin-hc-state ${tone}`}>
          <span className="status-dot" />
          {state}
        </div>
        {!relayGate && (
          <span className="admin-hc-sub">
            backend does not report the gate (no /admin/relayGate answer)
          </span>
        )}
        {tripped && (
          <span className="admin-hc-sub">
            {relayGate.since
              ? `since ${fmtTime(relayGate.since)} (${fmtSince(relayGate.since) === "now" ? "just now" : `${fmtSince(relayGate.since)} ago`})`
              : "since unknown"}
            {" · "}
            {relayGate.reason || "no reason recorded"}
          </span>
        )}
        {relayGate && !tripped && (
          <span className="admin-hc-sub">relay dials, token refresh and history reads allowed</span>
        )}
        {error && <p className="settings-error">{error}</p>}
      </div>

      {relayGate && (
        <>
          <div className="relay-gate-events-head panel-meta">
            recent counted refusals · {relayGate.events.length}
          </div>
          {events.length === 0 && <p className="empty-note">none in the window</p>}
          {events.map((e, i) => {
            const at = eventTime(e);
            // node-bot sends kind "429" | "refusal" plus the HTTP status, so a
            // 429 would otherwise read "429 429".
            const status = e.status != null ? String(e.status) : null;
            const what = [e.kind, status !== e.kind ? status : null].filter(Boolean).join(" ");
            const who = [botName(e.botId), e.steamId].filter(Boolean).join(" · ");
            return (
              <div key={i} className="admin-err-row">
                <span className="admin-err-time">{at ? fmtTime(at) : "?"}</span>
                <span className="admin-err-src">{what || "event"}</span>
                <span className="admin-err-msg warn">
                  {[who, e.reason ?? e.detail].filter(Boolean).join(" · ") || "no detail"}
                </span>
              </div>
            );
          })}
        </>
      )}

      {confirm === "rearm" && (
        <ConfirmDialog
          title="Re-arm the Rust+ relay gate?"
          detail="Relay bots start dialing companion-rust.facepunch.com again and the weekly token refresh resumes. Only do this once the cause of the trip is understood."
          confirmLabel="Re-arm"
          busy={busy}
          onConfirm={run}
          onCancel={() => setConfirm(null)}
        />
      )}
      {confirm === "trip" && (
        <ConfirmDialog
          title="Trip the Rust+ relay gate?"
          detail="This is a real trip: every relay socket closes, requests to Facepunch stop, and a CRITICAL alert pings the owners. It stays tripped until someone re-arms it here."
          confirmLabel="Trip the gate"
          busy={busy}
          onConfirm={run}
          onCancel={() => setConfirm(null)}
        />
      )}
    </section>
  );
};

export default RelayGateCard;
