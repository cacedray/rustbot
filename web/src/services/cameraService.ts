import { TOKEN } from "../types";
import { noteAuthResponse } from "./session";

// Rust+ camera PoC API (backend /bots/camera/**, owner/shared/admin gated).
//
// Worth knowing before reading the "quality" fields: a Rust+ camera is not a video
// stream. The game server sends a raycast buffer (AppCameraRays) and the node-bot
// reconstructs a PNG from it, so width/height below are the SERVER's
// camerarenderer.* settings, not anything this page can change.

const enc = (value: string) => encodeURIComponent(value ?? "");

const apiURL = "/api";

const authedFetch = (path: string, token: TOKEN, init: RequestInit = {}) =>
  fetch(`${apiURL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token ?? ""}`,
      ...init.headers,
    },
  }).then(noteAuthResponse);

// What AppCameraInfo.controlFlags says this camera allows. `kind` stays vague about
// "drone" on purpose: the protocol only tells us the thing moves.
export interface CameraControls {
  raw: number;
  canMove: boolean;
  canLook: boolean;
  canSprintDuck: boolean;
  canFire: boolean;
  canReload: boolean;
  crosshair: boolean;
  kind: "static" | "mobile" | "turret";
}

export interface CameraStatus {
  subscribed: boolean;
  cameraId?: string;
  width?: number | null;
  height?: number | null;
  nearPlane?: number | null;
  farPlane?: number | null;
  controls?: CameraControls;
  frameSeq?: number;
  framesRendered?: number;
  subscribedAt?: number;
  idleTimeoutMs?: number;
  // Subscribed, but no rays have arrived for a while. Both sides still consider
  // the session valid, so there is no error to show — this is the only signal
  // that the game server's render pipeline stopped.
  stalled?: boolean;
}

export interface CameraResult extends CameraStatus {
  ok: boolean;
  // The node-bot's reason for a refusal ("not_found" = no camera with that id on
  // this server, "bot is not running", ...). Rendered verbatim: finding out which
  // identifiers answer is the entire point of the page.
  error?: string;
}

export const subscribeCamera = async (
  botId: string,
  cameraId: string,
  token: TOKEN,
): Promise<CameraResult> => {
  try {
    const res = await authedFetch(`/bots/camera/subscribe?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cameraId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, subscribed: false, error: data?.error ?? `HTTP ${res.status}` };
    return { ok: true, subscribed: true, ...data };
  } catch (err) {
    console.error("camera subscribe failed:", err);
    return { ok: false, subscribed: false, error: "request failed" };
  }
};

export const unsubscribeCamera = async (botId: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/camera/unsubscribe?botId=${enc(botId)}`, token, {
      method: "POST",
    });
    return res.ok;
  } catch (err) {
    console.error("camera unsubscribe failed:", err);
    return false;
  }
};

export const getCameraStatus = async (botId: string, token: TOKEN): Promise<CameraStatus | null> => {
  try {
    const res = await authedFetch(`/bots/camera/status?botId=${enc(botId)}`, token);
    if (!res.ok) return null;
    return (await res.json()) as CameraStatus;
  } catch {
    return null;
  }
};

// One movement/look packet. Costs a Rust+ token per accepted send, so the node-bot
// rate limits it and answers { throttled: true } for the ones it drops — that is a
// success, not an error.
export const sendCameraInput = async (
  botId: string,
  buttons: string[],
  x: number,
  y: number,
  token: TOKEN,
): Promise<{ ok: boolean; throttled?: boolean; error?: string }> => {
  try {
    const res = await authedFetch(`/bots/camera/input?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buttons, x, y }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data?.error ?? `HTTP ${res.status}` };
    return { ok: true, throttled: !!data?.throttled };
  } catch {
    return { ok: false, error: "request failed" };
  }
};

// The newest reconstructed frame. Like the map JPEG it needs the Bearer header, so
// it cannot ride a bare <img src> and comes back as a blob URL the CALLER owns:
// revoke the previous one on every replace and on unmount, or a 10fps poll leaks a
// PNG every 100ms. null = no frame yet (normal for the first ~0.5s after
// subscribing — the decoder needs 11 ray broadcasts before it can draw).
export const fetchCameraFrame = async (botId: string, token: TOKEN): Promise<string | null> => {
  try {
    const res = await authedFetch(`/bots/camera/frame?botId=${enc(botId)}`, token);
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
};
