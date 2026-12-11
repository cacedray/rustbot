import type { CameraLink } from "./cameraSocket";
import type { SessionState } from "./cameraTypes";

// Every sentence the camera stage shows, in one place so the copy rules
// (no em dashes, no hype, short sentences) can be checked
// in one read. The session always runs on the BOT OWNER's Rust+ account, so
// the person fixing a refusal is often not the person reading it: the texts
// name the owner rather than saying "you".

const ERRORS: Record<string, string> = {
  player_online:
    "The game refused: the bot owner's character is logged in on this server. The owner has to leave the server (the game can stay open), then press Connect.",
  not_found: "No camera with that ID, or it is out of range or has no power.",
  access_denied: "This camera cannot be watched over Rust+.",
  no_player:
    "The game says the bot owner's character is not on this server. If it was asleep there, it was most likely killed. The owner has to respawn, log out again, then press Connect.",
  character_died:
    "The bot owner's sleeping character was killed, and the game cuts every camera when that happens. The owner has to respawn, log out again somewhere safe, then press Connect. A drone that was in the air has dropped where it was.",
  out_of_range:
    "The drone flew out of range of the bot owner's character and the game cut the control. It has dropped where it was.",
  update_app: "The game server refused the camera protocol version.",
  not_enabled: "Rust+ is turned off on this game server.",
  banned: "The game server refused the bot owner's account.",
  invalid_id: "That is not a valid camera ID.",
  no_token:
    "The bot owner has to link Rust+ again before a camera can be watched. Areas seen before can still be viewed.",
  no_premium:
    "The bot owner's account has no Rust+ Premium, so the game sends nothing to draw. Watching a camera here needs Premium on the owner's account.",
  account_busy: "The bot owner's Rust+ account has no free connection right now. Try again in a minute.",
  relay_paused: "Connections to the Rust+ relay are paused for a while. Try again later.",
  relay_refused: "The Rust+ relay refused the bot owner's login. The owner may have to link Rust+ again.",
  relay_down: "The Rust+ relay is not answering right now. Try again in a minute.",
  repair_needed:
    "The bot owner has to pair this server with Rust+ again in the game before a camera can be watched. Areas seen before can still be viewed.",
};

export const errorText = (code: string | null | undefined): string =>
  (code && ERRORS[code]) || `Could not connect (${code || "unknown error"}).`;

export type PillTone = "live" | "wait" | "off" | "free" | "err";

export interface StageStatus {
  pill: string;
  tone: PillTone;
  /** null hides the hint line (live and nothing to say). */
  hint: string | null;
}

const LOGGED_OUT_NOTE = "That only works while the bot owner's character is logged out of this server.";

export const stageStatus = (
  link: CameraLink,
  session: SessionState | null,
  hasStored: boolean,
  engineError: string | null,
  /** The view is flown by hand: it is not what the camera sees right now. */
  freeCam = false,
): StageStatus => {
  if (engineError) {
    return {
      pill: "ERROR",
      tone: "err",
      hint: "This browser could not start the 3D view. It needs WebGL with graphics acceleration turned on.",
    };
  }
  if (link === "denied") {
    return { pill: "ERROR", tone: "err", hint: "This account cannot open the camera of this bot." };
  }
  if (link === "unreachable") {
    return { pill: "NOT CONNECTED", tone: "off", hint: "The bot service is not reachable. Trying again." };
  }
  if (link === "retrying") {
    return { pill: "NOT CONNECTED", tone: "off", hint: "Lost the connection to Rustbot. Trying again." };
  }
  if (link === "connecting" || link === "closed" || !session) {
    return { pill: "CONNECTING", tone: "wait", hint: "Loading." };
  }
  if (session.scan) {
    return {
      pill: "LIVE",
      tone: "live",
      hint: `Scanning: the camera turns once around (step ${session.scan.step} of ${session.scan.total}), then returns to where it was.`,
    };
  }
  switch (session.status) {
    case "subscribed":
    case "simulated":
      // LIVE would claim the picture is the camera's own view. In free cam it
      // is whatever has been seen so far, looked at from wherever you fly.
      if (freeCam) return { pill: "FREE CAM · CAMERA CONNECTED", tone: "free", hint: null };
      return { pill: session.status === "simulated" ? "PRACTICE" : "LIVE", tone: "live", hint: null };
    case "connecting":
      return { pill: "CONNECTING", tone: "wait", hint: "Connecting to the camera." };
    case "error":
      return { pill: "ERROR", tone: "err", hint: errorText(session.error) };
    default:
      if (session.watching && session.watching.viewers.length) {
        const who = session.watching.viewers.join(", ");
        const what = session.watching.cameraId ? ` ${session.watching.cameraId}` : " a camera";
        return { pill: "NOT CONNECTED", tone: "off", hint: `${who} ${session.watching.viewers.length > 1 ? "are" : "is"} watching${what} live. Press Connect with that ID to join.` };
      }
      // Flying through what was seen before needs no sentence over the picture.
      if (freeCam && hasStored) return { pill: "FREE CAM · STORED VIEW", tone: "free", hint: null };
      return {
        pill: "NOT CONNECTED",
        tone: "off",
        hint: hasStored
          ? `Not live. This is what was seen before. Press Connect to go live. ${LOGGED_OUT_NOTE}`
          : `Enter a camera or drone ID and press Connect. ${LOGGED_OUT_NOTE}`,
      };
  }
};
