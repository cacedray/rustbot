import type { RustPlusLinkStatus } from "../services/botservices";

// Rust+ connection state -> what a user reads. The single place that copy
// lives: the bot list, the per-server banner and the setup checklist all take
// their words from here, so the three never describe one state three ways.
//
// The node-side `detail` is operator English and is never shown to users; this
// table is the user's version. An unknown state (a node-bot newer than this
// file) maps to null and renders as nothing rather than as a guess.
//
// Copy rules: describe, don't push; no em dashes; plain
// sentences.

/** ok: nothing to say. need: the user has to act. neutral: a fact, not a fault.
 *  quiet: transient, say it softly. */
export type ConnTone = "ok" | "need" | "neutral" | "quiet";

/** The one thing that fixes a `need` state. */
export type ConnAction = "relink" | "repair" | "stop" | null;

export interface ConnView {
  /** Short status word for the bot list (rendered mono, uppercase). */
  label: string;
  /** One sentence for the banner, the hover and the line under the name. */
  text: string;
  tone: ConnTone;
  action: ConnAction;
}

const PAIR_AGAIN = "Pair this server again in game: press ESC, open Rust+, then Pair with Server.";

const VIEWS: Record<string, ConnView> = {
  connected: { label: "Running", text: "", tone: "ok", action: null },
  connecting: { label: "Connecting", text: "Connecting", tone: "quiet", action: null },
  down: { label: "Reconnecting", text: "Reconnecting", tone: "quiet", action: null },
  server_offline: {
    label: "Server offline",
    text: "The game server is offline. The bot reconnects when it is back.",
    tone: "neutral",
    action: null,
  },
  relink_needed: {
    label: "Link expired",
    text: "Your Rust+ link has expired. Link it again to reconnect this bot.",
    tone: "need",
    action: "relink",
  },
  repair_needed: { label: "Pair again", text: PAIR_AGAIN, tone: "need", action: "repair" },
  pairing_rejected: { label: "Pair again", text: PAIR_AGAIN, tone: "need", action: "repair" },
  account_busy: {
    label: "Account busy",
    text: "This Steam account already has 2 bots connected. Stop one to start this one.",
    tone: "need",
    action: "stop",
  },
  relay_paused: {
    label: "Paused",
    text: "Connections to Rust+ are paused while we look into a problem.",
    tone: "neutral",
    action: null,
  },
};

// hasOwnProperty, not `in` or a bare index: the state string comes off the
// wire, and "constructor" must not resolve to Object's.
export const connView = (state: string | null | undefined): ConnView | null =>
  state && Object.prototype.hasOwnProperty.call(VIEWS, state) ? VIEWS[state] : null;

/** States that stay put until something else changes (a re-link, a re-pair, a
 *  stopped bot, an operator re-arm), each of which arrives as a new snapshot.
 *  The dashboard stops its map retry loop while one holds. The transient ones
 *  (connecting, down, server_offline) keep retrying, as before. */
const LATCHED = new Set([
  "relink_needed",
  "repair_needed",
  "pairing_rejected",
  "account_busy",
  "relay_paused",
]);

export const connBlocksMap = (state: string | null | undefined): boolean =>
  !!state && LATCHED.has(state);

// ---- the account's Rust+ link ----

export type LinkHealth = "ok" | "expired" | "rejected" | "no_steam_login" | "steam_mismatch" | "none";

/** Linked but with no readable expiry counts as ok: the backend said linked,
 *  and a missing date is not evidence of anything. */
export const linkHealth = (s: RustPlusLinkStatus, now = Date.now()): LinkHealth => {
  if (s.reason === "no_steam_login" || s.reason === "steam_mismatch") return s.reason;
  if (!s.linked) return "none";
  if (s.rejected) return "rejected";
  if (s.expiresAt !== null && s.expiresAt <= now) return "expired";
  return "ok";
};

/** User copy for the two link states only a different sign-in fixes. */
export const linkUnusableText = (h: LinkHealth): string | null =>
  h === "no_steam_login"
    ? "Sign in with Steam first, then link Rust+ with the same Steam account."
    : h === "steam_mismatch"
      ? "Link Rust+ with the same Steam account you use to sign in to Rustbot."
      : null;

/** "21 Nov 2026" in the reader's locale. */
export const fmtLinkDate = (ms: number): string =>
  new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
