import React, { useEffect, useRef, useState } from "react";
import { HERO_GRID, HERO_META, HERO_SEED, HERO_TEAM_GRID, HERO_WIPE_DAYS } from "./heroSnapshot";

// The "#live" showcase: six dashboard panels rendered with the live view's own
// markup and classes (lv-* in App.css), running on a local demo snapshot.
//
// Deliberately NOT the components from components/dashboard/: those are
// optimistic-POST controls wired to a bot id and a token, and on a public page
// every click would 401 and snap back. Recreating the exact markup over local
// state keeps the toggles, the filter and the chat genuinely interactive with
// zero API traffic — what a visitor plays with here is pixel-identical to what
// they operate after signing in, which is the section's whole claim.

type DemoSwitch = { id: string; name: string; on: boolean };

type DemoTrackedMember = { name: string; on: boolean };
type DemoTrackedPlayer = { id: string; name: string; on: boolean; last: string };

type DemoChatRow = { t: string; who: string; bot: boolean; msg: string };

// The demo team is the hero's team, so the demo server is the hero's server:
// every grid cell, the seed and the map size are read off the hero snapshot
// rather than typed, which is what stops the two halves of the page from
// describing two different maps.
const SEED_CHAT: DemoChatRow[] = [
  { t: "18:02", who: "jonte", bot: false, msg: "!pop" },
  { t: "18:02", who: "BOT", bot: true, msg: "Currently 187 out of 250 playing." },
  { t: "18:04", who: "kez", bot: false, msg: "!heli" },
  { t: "18:04", who: "BOT", bot: true, msg: `Patrol Helicopter is in ${HERO_GRID.heli}.` },
  { t: "18:07", who: "mira", bot: false, msg: '!find "sulfur"' },
  { t: "18:07", who: "BOT", bot: true, msg: `Sulfur: 20 Scrap in ${HERO_GRID.findShop}` },
  { t: "18:09", who: "sil", bot: false, msg: "anyone got meds?" },
];

// Canned answers in the real bot's own wording (see RustCommandHandler) so the
// demo teaches the actual product voice.
const DEMO_REPLIES: Record<string, string> = {
  "!pop": "Currently 187 out of 250 playing.",
  "!time": "In-game time 19:24. Dusk in 21m.",
  "!wipe": `Wipe was ${HERO_WIPE_DAYS} days ago (map ${HERO_META.mapSize}, seed ${HERO_SEED}).`,
  "!heli": `Patrol Helicopter is in ${HERO_GRID.heli}.`,
  "!cargo": `Cargo Ship is in ${HERO_GRID.cargo}.`,
  "!upkeep": "main 41h · farm 9h · comp LOW 38m",
  "!online": "4 of 6 tracked online: benzo, dex, kruger, wickedlad.",
  "!devices": "6 devices: base (3), sam site, heater, neon sign.",
  "!help": "38 commands: !pop !time !wipe !heli !cargo !price !find !track …",
};

const demoReply = (text: string): string =>
  DEMO_REPLIES[text.split(" ")[0].toLowerCase()] ??
  "The demo bot only knows the basics. !help lists what the real one answers.";

const nowHM = () => {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// ---- Smart Switches demo -------------------------------------------------

const SwitchesDemo: React.FC = () => {
  const [groupOn, setGroupOn] = useState(true);
  const [members, setMembers] = useState<DemoSwitch[]>([
    { id: "lights", name: "lights", on: true },
    { id: "turrets", name: "turrets", on: true },
    { id: "smelters", name: "smelters", on: false },
  ]);
  const [loose, setLoose] = useState<DemoSwitch[]>([
    { id: "sam", name: "sam site", on: true },
    { id: "heater", name: "heater", on: false },
    { id: "neon", name: "neon sign", on: false },
  ]);

  const flipIn =
    (set: React.Dispatch<React.SetStateAction<DemoSwitch[]>>, id: string) => () =>
      set((list) => list.map((m) => (m.id === id ? { ...m, on: !m.on } : m)));

  const flipAll = () => {
    const target = !groupOn;
    setGroupOn(target);
    setMembers((list) => list.map((m) => ({ ...m, on: target })));
  };

  const tile = (m: DemoSwitch, set: React.Dispatch<React.SetStateAction<DemoSwitch[]>>) => (
    <button
      key={m.id}
      type="button"
      className={`lv-sw-tile${m.on ? " on" : ""}`}
      aria-label={`toggle ${m.name}`}
      onClick={flipIn(set, m.id)}
    >
      <span className="lv-sw-dot" />
      <span className="lv-sw-tname">{m.name}</span>
      <span className="lv-sw-state">{m.on ? "ON" : "OFF"}</span>
      <span className="lv-switch sm">
        <span className="knob" />
      </span>
    </button>
  );

  const gOn = members.filter((m) => m.on).length;
  const lOn = loose.filter((m) => m.on).length;

  return (
    <section className="panel">
      <div className="panel-head">
        <span className="panel-title">Smart Switches</span>
        <span className="panel-meta">6 devices · 1 group</span>
      </div>
      <div className="lv-sw-rows">
        <section className="lv-sw-group">
          <header className="lv-sw-ghead">
            <span className="lv-sw-gname">base</span>
            <span className="lv-sw-badge">GROUP</span>
            <span className="lv-sw-ticks">
              {members.map((m) => (
                <span key={m.id} className={`lv-sw-tick${m.on ? " on" : ""}`} />
              ))}
            </span>
            <span className={`lv-sw-count${gOn ? " on" : ""}`}>
              {gOn}/{members.length} on
            </span>
            <span className="lv-sw-gap" />
            <span className="lv-sw-all">ALL</span>
            <button
              type="button"
              className={`lv-switch${groupOn ? " on" : ""}`}
              aria-label="toggle all in base"
              onClick={flipAll}
            >
              <span className="knob" />
            </button>
          </header>
          <div className="lv-sw-tiles">{members.map((m) => tile(m, setMembers))}</div>
        </section>
        <section className="lv-sw-group" style={{ marginTop: 12 }}>
          <header className="lv-sw-ghead">
            <span className="lv-sw-ungrouped">UNGROUPED</span>
            <span className="lv-sw-rule" />
            <span className={`lv-sw-count${lOn ? " on" : ""}`}>
              {lOn}/{loose.length} on
            </span>
          </header>
          <div className="lv-sw-tiles">{loose.map((m) => tile(m, setLoose))}</div>
        </section>
      </div>
    </section>
  );
};

// ---- Tracked demo --------------------------------------------------------

const TrackedDemo: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [group, setGroup] = useState<{ name: string; members: DemoTrackedMember[] } | null>({
    // The group pinned on the hero map, so the panel and the marker are the
    // same six players (four of them online, as the marker's label says).
    name: HERO_GRID.group,
    members: [
      { name: "benzo", on: true },
      { name: "dex", on: true },
      { name: "fraggle", on: false },
      { name: "kruger", on: true },
      { name: "snowballz", on: false },
      { name: "wickedlad", on: true },
    ],
  });
  const [players, setPlayers] = useState<DemoTrackedPlayer[]>([
    { id: "chef", name: "chef", on: true, last: "" },
    { id: "l0wt4b", name: "l0wt4b", on: false, last: "6h" },
    { id: "sammy", name: "sammy", on: false, last: "2d1h" },
  ]);

  const gm = group ? group.members : [];
  const gOnline = gm.filter((m) => m.on).length;
  let shown = gm.filter((m) => (onlineOnly || !open ? m.on : true));
  if (!open && !onlineOnly && shown.length === 0) shown = gm.slice(0, 2);
  const hidden = gm.length - shown.length;
  const playersOn = players.filter((p) => p.on).length;
  const totalOnline = gOnline + playersOn;
  const totalPlayers = gm.length + players.length;
  const groupsN = group ? 1 : 0;
  const visPlayers = players.filter((p) => !onlineOnly || p.on);
  const empty = !group && players.length === 0;

  return (
    <section className="panel">
      <div className="panel-head lv-tt-head">
        <span className="panel-title">Tracked</span>
        <span className={`lv-tt-online${totalOnline ? " on" : ""}`}>{totalOnline} online</span>
        <span className="lv-tt-headmeta">
          · {groupsN} {groupsN === 1 ? "group" : "groups"} / {totalPlayers}{" "}
          {totalPlayers === 1 ? "player" : "players"}
        </span>
        <div className="lv-tt-filter">
          <button
            type="button"
            className={onlineOnly ? "" : "active"}
            onClick={() => setOnlineOnly(false)}
          >
            ALL
          </button>
          <button
            type="button"
            className={onlineOnly ? "active" : ""}
            onClick={() => setOnlineOnly(true)}
          >
            ONLINE
          </button>
        </div>
      </div>
      {empty ? (
        <p className="empty-note">
          Nobody tracked. Drop a team with <code>+ Group</code> on the map (or{" "}
          <code>!tgnew</code> in game), track players with <code>!track</code>.
        </p>
      ) : (
        <div className="lv-tt-rows">
          {group && (
            <div className={`lv-tt-card${gOnline ? " on" : ""}`}>
              <div className="lv-tt-card-head">
                <button
                  type="button"
                  className="lv-tt-card-toggle"
                  onClick={() => setOpen((o) => !o)}
                >
                  <span className={`lv-tt-tag${gOnline ? " on" : ""}`}>{group.name}</span>
                  <span className="lv-tt-spacer" />
                  <span className={`lv-tt-count${gOnline ? " on" : ""}`}>
                    {gOnline}/{gm.length}
                  </span>
                  <span className="lv-tt-caret">{open ? "▾" : "▸"}</span>
                </button>
                <button
                  type="button"
                  className="lv-tt-x"
                  aria-label={`delete group ${group.name}`}
                  title="delete group"
                  onClick={() => setGroup(null)}
                >
                  ×
                </button>
              </div>
              <div className="lv-tt-members">
                {shown.map((m) => (
                  <span key={m.name} className={`lv-tt-member${m.on ? " on" : ""}`}>
                    {m.name}
                  </span>
                ))}
                {hidden > 0 && <span className="lv-tt-hidden">+{hidden}</span>}
              </div>
            </div>
          )}
          {visPlayers.length > 0 && (
            <div className="lv-tt-psec">
              <div className="lv-tt-phead">
                <span className="lv-tt-plabel">PLAYERS</span>
                <span className="lv-tt-pline" />
                <span className="lv-tt-pcount">
                  {playersOn}/{players.length} online
                </span>
              </div>
              <div className="lv-tt-pgrid">
                {visPlayers.map((p) => (
                  <div key={p.id} className={`lv-tt-player${p.on ? " on" : ""}`}>
                    <span className={`lv-tt-dot${p.on ? " on" : ""}`} />
                    <span className={`lv-tt-pname${p.on ? " on" : ""}`}>{p.name}</span>
                    <span className="lv-tt-plast">{p.on ? "" : p.last}</span>
                    <button
                      type="button"
                      className="lv-tt-x"
                      aria-label="stop tracking"
                      title="stop tracking"
                      onClick={() => setPlayers((list) => list.filter((x) => x.id !== p.id))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

// ---- Command Log demo ----------------------------------------------------

const ChatDemo: React.FC = () => {
  const [chat, setChat] = useState<DemoChatRow[]>(SEED_CHAT);
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(false);
  const replyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && dirtyRef.current) {
      el.scrollTop = el.scrollHeight;
      dirtyRef.current = false;
    }
  }, [chat]);

  useEffect(() => () => {
    if (replyTimer.current) clearTimeout(replyTimer.current);
  }, []);

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    dirtyRef.current = true;
    setChat((rows) => [...rows, { t: nowHM(), who: "you", bot: false, msg: text }]);
    setDraft("");
    if (text.startsWith("!")) {
      const reply = demoReply(text);
      if (replyTimer.current) clearTimeout(replyTimer.current);
      replyTimer.current = setTimeout(() => {
        dirtyRef.current = true;
        setChat((rows) => [...rows, { t: nowHM(), who: "BOT", bot: true, msg: reply }]);
      }, 650);
    }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <span className="panel-title">Command Log</span>
        <span className="panel-meta">team chat · in-game</span>
      </div>
      <div className="lv-chat-rows" ref={scrollRef}>
        {chat.map((r, i) => (
          <div className="lv-chat-row" key={i}>
            <span className="lv-chat-time">{r.t}</span>
            <span className={`lv-chat-player${r.bot ? " bot" : ""}`}>{r.who}</span>
            <span
              className={`lv-chat-resp${r.msg.startsWith("!") ? " cmd" : ""}${r.bot ? "" : " player-msg"}`}
            >
              {r.msg}
            </span>
          </div>
        ))}
      </div>
      <div className="lv-chat-input">
        <input
          type="text"
          placeholder="Send to team chat… commands start with !"
          aria-label="Send to team chat"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") send();
          }}
        />
        <button type="button" className="lv-send-btn" disabled={!draft.trim()} onClick={send}>
          SEND
        </button>
      </div>
    </section>
  );
};

// ---- Static panels (team, events, upkeep) --------------------------------

const TeamDemo: React.FC = () => (
  <section className="panel">
    <div className="panel-head">
      <span className="panel-title">Team</span>
      <span className="panel-meta">4/5 online</span>
    </div>
    <div className="lv-team-grid" style={{ paddingBottom: 12 }}>
      <div className="lv-team-row">
        <span className="lv-dot ok" />
        <span className="lv-team-name">
          jonte<span className="lv-tag leader"> LEADER</span>
        </span>
        <span className="lv-team-pos">{HERO_TEAM_GRID.jonte}</span>
      </div>
      <div className="lv-team-row">
        <span className="lv-dot ok" />
        <span className="lv-team-name">kez</span>
        <span className="lv-team-pos">{HERO_TEAM_GRID.kez}</span>
      </div>
      <div className="lv-team-row">
        <span className="lv-dot dead" />
        <span className="lv-team-name">mira</span>
        <span className="lv-team-pos">{HERO_TEAM_GRID.mira}</span>
      </div>
      <div className="lv-team-row">
        <span className="lv-dot ok" />
        <span className="lv-team-name">
          sil<span className="lv-tag afk"> AFK</span>
        </span>
        <span className="lv-team-pos">{HERO_TEAM_GRID.sil}</span>
      </div>
      <div className="lv-team-row offline">
        <span className="lv-dot off" />
        <span className="lv-team-name">tomas</span>
        <span className="lv-team-pos">4h ago</span>
      </div>
    </div>
  </section>
);

const EventsDemo: React.FC = () => (
  <section className="panel">
    <div className="panel-head">
      <span className="panel-title">Events</span>
    </div>
    <div className="lv-ev-grid" style={{ paddingBottom: 12 }}>
      <div className="lv-ev-row active">
        <span className="lv-ev-bar" />
        <div className="lv-ev-body">
          <div className="lv-ev-title">Patrol Helicopter</div>
          <div className="lv-ev-detail">on map · {HERO_GRID.heli}</div>
        </div>
        <span className="lv-ev-time">LIVE</span>
      </div>
      <div className="lv-ev-row active">
        <span className="lv-ev-bar" />
        <div className="lv-ev-body">
          <div className="lv-ev-title">Cargo Ship</div>
          <div className="lv-ev-detail">on map · {HERO_GRID.cargo}</div>
        </div>
        <span className="lv-ev-time">LIVE</span>
      </div>
      <div className="lv-ev-row stale">
        <span className="lv-ev-bar" />
        <div className="lv-ev-body">
          <div className="lv-ev-title">Large Oil crate</div>
          <div className="lv-ev-detail">crate called</div>
        </div>
        <span className="lv-ev-time">47m ago</span>
      </div>
      <div className="lv-ev-row never">
        <span className="lv-ev-bar" />
        <div className="lv-ev-body">
          <div className="lv-ev-title">Small Oil crate</div>
          <div className="lv-ev-detail">not called yet</div>
        </div>
        <span className="lv-ev-time">—</span>
      </div>
      <div className="lv-ev-row never">
        <span className="lv-ev-bar" />
        <div className="lv-ev-body">
          <div className="lv-ev-title">Deepsea</div>
          <div className="lv-ev-detail">closed</div>
        </div>
        <span className="lv-ev-time">—</span>
      </div>
    </div>
  </section>
);

const UpkeepDemo: React.FC = () => (
  <section className="panel">
    <div className="panel-head">
      <span className="panel-title">TC Upkeep</span>
    </div>
    <div className="lv-tc-rows">
      <div>
        <div className="lv-tc-head">
          <span className="lv-tc-name">main</span>
          <span className="lv-tc-time ok">41h02m</span>
        </div>
        <div className="lv-tc-bar">
          <div className="lv-tc-fill" style={{ width: "87%" }} />
        </div>
        <div className="lv-tc-res">
          <span>wood 12.4k</span>
          <span>stone 8.1k</span>
          <span>frags 2.3k</span>
          <span>HQM 140</span>
          <span className="lv-tc-slots">21/24 slots</span>
        </div>
      </div>
      <div>
        <div className="lv-tc-head">
          <span className="lv-tc-name">farm</span>
          <span className="lv-tc-time ok">9h14m</span>
        </div>
        <div className="lv-tc-bar">
          <div className="lv-tc-fill" style={{ width: "25%" }} />
        </div>
        <div className="lv-tc-res">
          <span>wood 3.2k</span>
          <span>stone 900</span>
          <span className="lv-tc-slots">6/24 slots</span>
        </div>
      </div>
      <div>
        <div className="lv-tc-head">
          <span className="lv-tc-name">comp</span>
          <span className="lv-tc-time warn">38m</span>
        </div>
        <div className="lv-tc-bar">
          <div className="lv-tc-fill" style={{ width: "17%" }} />
        </div>
        <div className="lv-tc-res">
          <span>stone 1.1k</span>
          <span className="lv-tc-slots">4/24 slots</span>
        </div>
      </div>
    </div>
  </section>
);

// ---- The section body ----------------------------------------------------

interface Demo {
  tag: string;
  title: string;
  body: React.ReactNode;
  hint?: string;
  src: string;
  panel: React.ReactNode;
}

const DEMOS: Demo[] = [
  {
    tag: "Smart devices",
    title: "One tile per switch, one toggle per group",
    body: (
      <>
        Groups converge to one state with the ALL toggle, and flipping a single member never
        drags the group with it. The ticks in the header report where every member actually
        sits.
      </>
    ),
    hint: "↳ live demo, flip anything",
    src: "components/dashboard/SmartSwitches.tsx",
    panel: <SwitchesDemo />,
  },
  {
    tag: "Player tracking",
    title: "Enemies, filed by grid cell",
    body: (
      <>
        Tracked groups collapse to whoever is online, the rest are one +N away. ONLINE trims
        the whole panel to who matters right now, the card expands to the full roster, and the
        X untracks, exactly like it does in the app.
      </>
    ),
    hint: "↳ live demo, filter and expand",
    src: "components/dashboard/TrackedTeams.tsx",
    panel: <TrackedDemo />,
  },
  {
    tag: "Team chat",
    title: "The transcript, with a send box",
    body: (
      <>
        Everything said in team chat and every bot reply lands here, and the input sends
        straight back into the game. Type <code style={{ fontFamily: "var(--font-mono)" }}>!pop</code>,{" "}
        <code style={{ fontFamily: "var(--font-mono)" }}>!heli</code> or{" "}
        <code style={{ fontFamily: "var(--font-mono)" }}>!upkeep</code> below, the demo bot
        answers with the same strings the real one uses.
      </>
    ),
    hint: "↳ live demo, send a command",
    src: "components/dashboard/CommandLog.tsx",
    panel: <ChatDemo />,
  },
  {
    tag: "Team",
    title: "Your roster, with positions",
    body: (
      <>
        Grid positions update every two seconds. Dots say alive, dead or offline, tags mark
        the leader and whoever went AFK, and offline rows show how long they have been gone
        instead.
      </>
    ),
    src: "components/dashboard/TeamRoster.tsx",
    panel: <TeamDemo />,
  },
  {
    tag: "Events",
    title: "Heli and cargo, with memory",
    body: (
      <>
        Live events say LIVE and where. Everything else keeps a last-seen clock, so logging in
        at 3am still tells you what you missed and how long ago it happened.
      </>
    ),
    src: "components/dashboard/EventStatus.tsx",
    panel: <EventsDemo />,
  },
  {
    tag: "Upkeep",
    title: "Cupboards that report in",
    body: (
      <>
        Time left, stock and how full the box actually is. The time goes amber under an hour,
        and the bot shouts in team chat before anything starts decaying.
      </>
    ),
    src: "components/dashboard/TcUpkeep.tsx",
    panel: <UpkeepDemo />,
  },
];

const LiveDemos: React.FC = () => (
  <div className="lp-demos">
    {DEMOS.map((d, i) => (
      <div className={`lp-demo${i % 2 === 1 ? " flip" : ""}`} key={d.src}>
        <div className="lp-demo-copy">
          <div className="lp-card-tag">{d.tag}</div>
          <h3>{d.title}</h3>
          <p>{d.body}</p>
          {d.hint && <span className="lp-demo-hint">{d.hint}</span>}
          <span className="lp-demo-src">{d.src}</span>
        </div>
        <div className="lp-demo-panel">{d.panel}</div>
      </div>
    ))}
  </div>
);

export default LiveDemos;
