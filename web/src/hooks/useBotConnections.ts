import { useCallback, useEffect, useRef, useState } from "react";
import { TOKEN } from "../types";
import { BotConnections, getBotConnections } from "../services/botservices";

// Per-bot Rust+ connection state for the bot list (GET /bots/connections).
//
// Polled every 20s, and only while the tab is visible: a background tab has
// nobody reading the dots. Becoming visible again polls at once, so a returning
// user never reads a 20s-old state. A backend without the endpoint answers 404
// once and is never asked again for the life of the page, so an older backend
// does not get a 404 line in its access log every 20 seconds per open tab.

const POLL_MS = 20000;
// After a bot is switched on or off, ask again shortly rather than waiting out
// the full interval: that is exactly when the user is looking at the dot.
const AFTER_CHANGE_MS = 4000;

export interface BotConnectionsView {
  /** botId -> state. Empty until the first answer; bots absent from it have no
   *  known state (stopped, or a backend that does not report it). */
  connections: BotConnections;
  /** null until the first answer; false = this backend has no such endpoint. */
  supported: boolean | null;
}

/**
 * @param changeKey any string that changes when the set of running bots does
 *   (e.g. their joined ids). A change schedules one early re-poll.
 */
export const useBotConnections = (token: TOKEN, changeKey = ""): BotConnectionsView => {
  const [connections, setConnections] = useState<BotConnections>({});
  const [supported, setSupported] = useState<boolean | null>(null);
  const unsupported = useRef(false);
  const inFlight = useRef(false);

  const poll = useCallback(async () => {
    if (!token || unsupported.current || inFlight.current) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    inFlight.current = true;
    try {
      const result = await getBotConnections(token);
      if (result.kind === "ok") {
        setConnections(result.connections);
        setSupported(true);
      } else if (result.kind === "unsupported") {
        unsupported.current = true;
        setConnections({});
        setSupported(false);
      }
      // "error": keep the last map; the next tick tries again.
    } finally {
      inFlight.current = false;
    }
  }, [token]);

  useEffect(() => {
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll]);

  // Skip the mount: the effect above already polled.
  const firstKey = useRef(true);
  useEffect(() => {
    if (firstKey.current) {
      firstKey.current = false;
      return;
    }
    const t = window.setTimeout(poll, AFTER_CHANGE_MS);
    return () => window.clearTimeout(t);
  }, [changeKey, poll]);

  return { connections, supported };
};
