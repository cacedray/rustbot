import React, { useCallback, useEffect, useState } from "react";
import { BotData } from "../types";
import { useAuth } from "../context/AuthContext";
import {
  BotConnections,
  getRustPlusLink,
  savedJson,
  type RustPlusLinkStatus,
} from "../services/botservices";
import { EXT_STORE_URL } from "../hooks/useRustPlusLink";
import { connView, linkHealth, linkUnusableText, type LinkHealth } from "../utils/rustplusStatus";
import LinkRustPlusButton from "./LinkRustPlusButton";

// First-run checklist on the dashboard. The reason it exists is step 2: a new
// user signs in with Steam once, here, and has no way to guess that a SECOND
// Steam sign-in on Facepunch's own site is what lets Rustbot receive their
// pairings. Without it, pairing in game does nothing visible and the bot list
// just stays empty. So the steps are numbered, the first open one carries the
// accent, and step 2 says plainly what it is.
//
// Shown until all four are done once (then never again for that user in this
// browser), or until dismissed. Regressions after that, such as an expired link
// or a server that needs pairing again, are the bot list's and the server
// banner's to report.
//
// localStorage is a convenience here and nothing more: blocked storage just
// means the checklist may show again, so every access is wrapped.

const STEP_COUNT = 4;

const storageKey = (kind: "dismissed" | "done", user: string | null) =>
  `rustbot.setup.${kind}.${user ?? "anon"}`;

const readFlag = (key: string): boolean => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

const writeFlag = (key: string) => {
  try {
    localStorage.setItem(key, "1");
  } catch {
    /* storage blocked: the flag just won't persist */
  }
};

interface SetupChecklistProps {
  /** The user's OWN bots: pairing and running are owner steps. */
  ownedBots: BotData[];
  botsLoaded: boolean;
  /** Node-bot runtime reachable (the header's SERVICE LIVE poll). */
  systemOn: boolean;
  connections: BotConnections;
  /** false = this backend has no /bots/connections; "running" then has to do. */
  connectionsSupported: boolean | null;
}

interface Step {
  title: string;
  sub: string | null;
  done: boolean;
  action?: React.ReactNode;
}

const SetupChecklist: React.FC<SetupChecklistProps> = ({
  ownedBots,
  botsLoaded,
  systemOn,
  connections,
  connectionsSupported,
}) => {
  const { token, user } = useAuth();
  const [dismissed, setDismissed] = useState(() => readFlag(storageKey("dismissed", user)));
  const [completedOnce, setCompletedOnce] = useState(() => readFlag(storageKey("done", user)));
  // undefined = still asking; null = could not tell (both endpoints failed).
  const [link, setLink] = useState<LinkHealth | null | undefined>(undefined);
  const [linkStatus, setLinkStatus] = useState<RustPlusLinkStatus | null>(null);

  const loadLink = useCallback(async () => {
    const status = await getRustPlusLink(token);
    if (status) {
      setLinkStatus(status);
      setLink(linkHealth(status));
      return;
    }
    // Older backend without /user/rustplusLink: "credentials on file" is the
    // best it can say, and it cannot tell an expired link from a good one.
    try {
      const cred = await savedJson(token);
      setLinkStatus(null);
      setLink(cred.linked ? "ok" : "none");
    } catch {
      setLink(null);
    }
  }, [token]);

  useEffect(() => {
    if (dismissed || completedOnce) return;
    loadLink();
  }, [dismissed, completedOnce, loadLink]);

  // The user can change under a mounted dashboard (log out, log in as someone
  // else); re-read that user's flags.
  useEffect(() => {
    setDismissed(readFlag(storageKey("dismissed", user)));
    setCompletedOnce(readFlag(storageKey("done", user)));
  }, [user]);

  const linkDone = link === "ok";
  const paired = ownedBots.length > 0;
  const runningBots = ownedBots.filter((b) => b.running && systemOn);
  // Running is not enough once the backend reports connection state: a bot
  // that is on but cannot reach Rust+ is exactly the case this list should
  // still be pointing at.
  const botUp =
    connectionsSupported === false
      ? runningBots.length > 0
      : runningBots.some((b) => connections[b.botId]?.state === "connected");
  const allDone = linkDone && paired && botUp;

  useEffect(() => {
    if (allDone && !completedOnce) {
      writeFlag(storageKey("done", user));
      setCompletedOnce(true);
    }
  }, [allDone, completedOnce, user]);

  // Nothing until every input has answered, so a user who is fully set up
  // never sees the list flash in and out on page load.
  if (dismissed || completedOnce || allDone) return null;
  if (!botsLoaded || link === undefined || link === null) return null;
  if (runningBots.length > 0 && connectionsSupported === null) return null;

  const linkSub =
    linkUnusableText(link) ??
    (link === "expired"
      ? "Your link has expired. Sign in again to renew it."
      : link === "rejected"
        ? "Facepunch no longer accepts your last link. Sign in again to renew it."
        : linkDone
          ? linkStatus
            ? "Linked. It renews automatically."
            : "Linked."
          : "A second Steam sign-in, this time on Facepunch's own site, so Rustbot can receive your server pairings. It needs the Rust+ Link browser extension.");

  // A running bot that is not connected says why, in the same words the bot
  // list uses for it. The transient states get a sentence instead of the bare
  // status word the banner uses.
  const blocked = runningBots
    .map((b) => connView(connections[b.botId]?.state))
    .find((v) => v && (v.tone === "need" || v.tone === "neutral"));
  const runSub = botUp
    ? null
    : runningBots.length === 0
      ? "Switch on Power next to the server under My bots."
      : blocked
        ? blocked.text
        : "Connecting to the game server.";

  const steps: Step[] = [
    { title: "Signed in with Steam", sub: null, done: true },
    {
      title: "Link Rust+",
      sub: linkSub,
      done: linkDone,
      action: linkDone ? undefined : (
        <div className="setup-actions">
          <LinkRustPlusButton
            label={link === "none" ? "Link Rust+" : "Link Rust+ again"}
            onLinked={loadLink}
          />
          <a className="ghost-btn setup-ext" href={EXT_STORE_URL} target="_blank" rel="noreferrer">
            Get the extension
          </a>
        </div>
      ),
    },
    {
      title: "Pair a server in game",
      sub: paired
        ? null
        : "In Rust, press ESC, open Rust+, then Pair with Server. The server then shows up under My bots.",
      done: paired,
    },
    { title: "Your bot is running", sub: runSub, done: botUp },
  ];

  const doneCount = steps.filter((s) => s.done).length;
  const current = steps.findIndex((s) => !s.done);

  const dismiss = () => {
    writeFlag(storageKey("dismissed", user));
    setDismissed(true);
  };

  return (
    <section className="panel setup-panel" aria-label="Setup checklist">
      <div className="panel-head">
        <h2 className="panel-title">Getting set up</h2>
        <span className="setup-head-right">
          <span className="panel-meta">
            {doneCount} of {STEP_COUNT} done
          </span>
          <button type="button" className="link-btn setup-hide" onClick={dismiss} title="Hide this checklist">
            Hide
          </button>
        </span>
      </div>
      <ol className="setup-steps">
        {steps.map((s, i) => (
          <li
            key={s.title}
            className={`setup-step${s.done ? " done" : i === current ? " current" : ""}`}
          >
            <span className="setup-num" aria-hidden="true">
              {s.done ? "✓" : i + 1}
            </span>
            <div className="setup-body">
              <span className="setup-title" aria-label={s.done ? `${s.title} (done)` : undefined}>
                {s.title}
              </span>
              {s.sub && <span className="setup-sub">{s.sub}</span>}
              {s.action}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
};

export default SetupChecklist;
