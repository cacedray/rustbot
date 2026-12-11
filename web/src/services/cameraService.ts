import { TOKEN } from "../types";
import { noteAuthResponse } from "./session";

// The camera page's one REST call: a single-use ticket for the /camws socket
// (docs/camera.md section 3). The backend checks access and asks node-bot for
// it; the ticket carries the owner's Rust+ identity server-side, so the
// browser never sees a token.

const enc = (value: string) => encodeURIComponent(value ?? "");

export type TicketResult =
  | { ok: true; ticket: string; expiresInMs: number }
  // status 0 = the request itself failed (offline, DNS, aborted).
  | { ok: false; status: number };

export const requestCameraTicket = async (botId: string, token: TOKEN): Promise<TicketResult> => {
  try {
    const res = noteAuthResponse(
      await fetch(`/api/bots/camera/ticket?botId=${enc(botId)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token ?? ""}` },
      }),
    );
    if (!res.ok) return { ok: false, status: res.status };
    const data = (await res.json()) as { ticket?: unknown; expiresInMs?: unknown };
    if (typeof data?.ticket !== "string") return { ok: false, status: 502 };
    return {
      ok: true,
      ticket: data.ticket,
      expiresInMs: typeof data.expiresInMs === "number" ? data.expiresInMs : 60000,
    };
  } catch (err) {
    console.error("camera ticket failed:", err);
    return { ok: false, status: 0 };
  }
};
