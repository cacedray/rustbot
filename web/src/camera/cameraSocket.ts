import { requestCameraTicket } from "../services/cameraService";
import type { TOKEN } from "../types";
import type { ClientMessage, ServerMessage } from "./cameraTypes";

// The browser's own websocket to node-bot's camera stream (docs/camera.md
// 4.2), opened with a one-time ticket. The dashboard's /ws channel cannot carry
// ~10 object lists a second, hence a second socket.
//
// Every (re)connect fetches a FRESH ticket: a ticket is single use and lives
// 60s, so retrying with the old one can only fail. Gives up for good when the
// backend says this user may not have it (401/403/404); everything else is
// retried with backoff.

export type CameraLink =
  | "connecting" // fetching a ticket / opening the socket
  | "open" // hello received
  | "retrying" // lost, waiting for the next attempt
  | "unreachable" // backend answered 502: node-bot is down; retrying
  | "denied" // 401/403/404 from the ticket endpoint: no retries
  | "closed"; // closed by the page

const PING_MS = 25000;
// A socket a NAT dropped without a close event looks open forever; anything
// at all (a pong included) within this window proves it is alive.
const SILENT_MS = 70000;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];

export interface CameraSocketOptions {
  botId: string;
  token: TOKEN;
  onMessage: (msg: ServerMessage) => void;
  onLink: (link: CameraLink) => void;
}

const streamUrl = (ticket: string) => {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}/camws?ticket=${encodeURIComponent(ticket)}`;
};

export class CameraSocket {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private closed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeard = 0;
  private opts: CameraSocketOptions;

  constructor(opts: CameraSocketOptions) {
    this.opts = opts;
  }

  start(): void {
    this.closed = false;
    void this.open();
  }

  /** False when the socket is not open; the message is dropped, not queued. */
  send(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(1000, "page closed");
      } catch {
        // already closing
      }
    }
    this.opts.onLink("closed");
  }

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.retryTimer = null;
    this.pingTimer = null;
  }

  private async open() {
    if (this.closed) return;
    this.opts.onLink("connecting");
    const t = await requestCameraTicket(this.opts.botId, this.opts.token);
    if (this.closed) return;
    if (!t.ok) {
      if (t.status === 401 || t.status === 403 || t.status === 404) {
        this.closed = true;
        this.opts.onLink("denied");
        return;
      }
      this.scheduleRetry(t.status === 502 ? "unreachable" : "retrying");
      return;
    }

    const ws = new WebSocket(streamUrl(t.ticket));
    this.ws = ws;
    ws.onmessage = (e) => {
      this.lastHeard = Date.now();
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(e.data)) as ServerMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return;
      if (msg.t === "hello") {
        this.attempt = 0;
        this.opts.onLink("open");
      }
      this.opts.onMessage(msg);
    };
    ws.onopen = () => {
      this.lastHeard = Date.now();
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastHeard > SILENT_MS) {
          ws.close();
          return;
        }
        this.send({ t: "ping" });
      }, PING_MS);
    };
    // A refused ticket (401 on the upgrade) is indistinguishable from a network
    // failure here: the browser only reports 1006. Both mean "get a new ticket",
    // and a real access problem is caught by the ticket endpoint next round.
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (!this.closed) this.scheduleRetry("retrying");
    };
  }

  private scheduleRetry(link: CameraLink) {
    this.opts.onLink(link);
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.retryTimer = setTimeout(() => void this.open(), delay);
  }
}
