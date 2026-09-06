import React, { useEffect, useState } from "react";
import AppHeader from "../components/AppHeader";
import AppFooter from "../components/AppFooter";
import { useAuth } from "../context/AuthContext";
import { getBotLimits } from "../services/botservices";

// Static documentation page — what the bot can do and how to use it.
// Rendered like a markdown file: short intro per section, command tables,
// minimal prose. Content mirrors node-bot's RustCommandHandler command set;
// when a command is added/changed there, update its row here.

type CmdRow = { cmd: string; alt?: string; desc: React.ReactNode };

const CmdTable = ({ rows }: { rows: CmdRow[] }) => (
  <table className="docs-table">
    <tbody>
      {rows.map((r) => (
        <tr key={r.cmd}>
          <td className="docs-table-cmd">
            <code className="docs-cmd">{r.cmd}</code>
            {r.alt && (
              <>
                {" "}
                <code className="docs-cmd docs-cmd-alt">{r.alt}</code>
              </>
            )}
          </td>
          <td>{r.desc}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

const NAV = [
  ["start", "Getting started"],
  ["commands", "Commands"],
  ["dashboard", "Live dashboard"],
  ["alerts", "Automatic alerts"],
  ["discord", "Discord"],
  ["notes", "Good to know"],
] as const;

// Written out, because this reads as a sentence rather than as a count. Beyond
// the range an account can plausibly be granted it falls back to the digits.
const SPELLED = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const spell = (n: number) => (n >= 0 && n < SPELLED.length ? SPELLED[n] : String(n));

/**
 * The reference itself, with no page furniture. Rendered inside TWO shells: the
 * signed-in /docs page (app header, below) and the public, prerendered
 * /rust-plus-bot-commands (landing bar, PublicDocs.tsx).
 *
 * It is shared rather than copied for one reason: this is 40 command
 * descriptions, and two copies of it would disagree the first time a command is
 * renamed. The limit arrives as a prop instead of being fetched here, so the
 * public page does not make an authenticated call it has no token for — a
 * crawler would collect a 401 on every visit.
 */
export const DocsBody: React.FC<{ runningLimit?: number }> = ({ runningLimit = 4 }) => (
      <>
        <h1>What the bot can do</h1>
        <p className="docs-intro">
          The bot sits in your team chat. Type commands right there, or in the
          bound Discord channel, both work the same. Multi-word names go in{" "}
          <code className="docs-cmd">"quotes"</code>.
        </p>

        <nav className="docs-nav">
          {NAV.map(([id, label]) => (
            <a key={id} href={`#${id}`}>
              {label}
            </a>
          ))}
        </nav>

        <section id="start" className="docs-section">
          <h2>Getting started</h2>
          <ol className="docs-steps">
            <li>
              <strong>Link Rust+.</strong> Open the settings gear on the
              dashboard and follow “Link with Rust+” once.
            </li>
            <li>
              <strong>Pair your server.</strong> In game: <em>ESC → Rust+ →
              Pair</em>. The server shows up on your dashboard, flip it on.
            </li>
            <li>
              <strong>Say hi.</strong> Type{" "}
              <code className="docs-cmd">!help</code> in team chat. Smart
              switches, alarms and storage monitors are added by pairing them
              from their in-game panel.
            </li>
          </ol>
          <p className="docs-note">
            {spell(runningLimit).charAt(0).toUpperCase() + spell(runningLimit).slice(1)}{" "}
            bots can run at the same time. Pair as many servers as you like,
            they all stay on your dashboard, but switching on one more than that
            asks you to stop one first. Pairing in game does that step for you:
            the quietest bot makes room, starting with one whose team has not
            been online for a day.
          </p>
        </section>

        <section id="commands" className="docs-section">
          <h2>Commands</h2>

          <h3>Server</h3>
          <CmdTable
            rows={[
              { cmd: "!pop", desc: "How many players are online (current / max)." },
              { cmd: "!time", desc: "In-game clock, plus minutes until sunset or sunrise." },
              { cmd: "!wipe", desc: "When the server last wiped and the next scheduled wipe." },
            ]}
          />

          <h3>Smart devices</h3>
          <p className="docs-note">
            Pair the device in game first. Smart Alarms register themselves on
            pairing: their alerts use the title and message you set in game,
            nothing else to do.
          </p>
          <CmdTable
            rows={[
              {
                cmd: "!add <name>",
                desc: (
                  <>
                    Save the most recently paired switch/monitor under a name.
                    For an older pairing: <code className="docs-cmd">!add &lt;name&gt; &lt;id&gt;</code>.
                  </>
                ),
              },
              { cmd: "!t <name>", alt: "!toggle", desc: "Flip a switch, or a whole group, on/off." },
              { cmd: "!toggleh <id>", desc: "Flip a switch by its raw entity id." },
              { cmd: "!devices", desc: "List every saved device." },
              { cmd: "!remove <name>", desc: "Forget a device." },
            ]}
          />

          <h3>Device groups</h3>
          <p className="docs-note">
            Toggling a group sets every member to the same state, so mixed
            switches converge. If a device and a group share a name,{" "}
            <code className="docs-cmd">!t</code> flips the device,{" "}
            <code className="docs-cmd">!togglegroup &lt;group&gt;</code> is the
            explicit group form.
          </p>
          <CmdTable
            rows={[
              { cmd: "!newgroup <group>", desc: "Create an empty group." },
              { cmd: "!gadd <group> <device>", desc: "Add a saved device to a group." },
              { cmd: "!gremove <group> <device>", desc: "Take a device out of a group." },
              { cmd: "!gdelete <group>", desc: "Delete the group (devices stay saved)." },
              { cmd: "!groups", desc: "List all groups and their members." },
            ]}
          />

          <h3>Upkeep</h3>
          <p className="docs-note">
            Pair a Storage Monitor on a tool cupboard to enable this.
          </p>
          <CmdTable
            rows={[
              { cmd: "!upkeep", desc: "Every monitored TC with its remaining time, on one line." },
              { cmd: "!upkeep <name>", desc: "One TC in full: exact time left plus wood/stone/frags/HQM stock." },
            ]}
          />

          <h3>Player tracking</h3>
          <p className="docs-note">
            Powered by BattleMetrics, works on servers that expose a player
            list (most community and modded servers; Facepunch officials hide
            it). Players are tracked by their stable id, so renaming doesn't
            shake them off.
          </p>
          <CmdTable
            rows={[
              { cmd: "!track <name>", desc: "Track an online player by name; joins and leaves are announced in team chat." },
              { cmd: "!tracki <id>", desc: "Track by BattleMetrics id, also works while the player is offline." },
              { cmd: "!untrack <name>", desc: "Stop tracking that player." },
              { cmd: "!tracklist", desc: "List everyone you track." },
              {
                cmd: "!online <name>",
                desc: "Is a tracked player on the server right now? Answers with last-seen when they're off. Bare !online lists everyone tracked who's currently on.",
              },
            ]}
          />

          <h3>Track groups</h3>
          <p className="docs-note">
            Pin an enemy team to a spot on the live map, the same groups you
            place with <em>+ Group</em> on the dashboard. Members' online
            status refreshes every couple of minutes and shows in the map
            page's Tracked panel; <code className="docs-cmd">!online</code>{" "}
            covers group members too.
          </p>
          <CmdTable
            rows={[
              {
                cmd: "!tgnew",
                alt: "!tgnew <grid>",
                desc: (
                  <>
                    Drop a track group where you're standing, stand at their
                    base and type it. Or name a grid cell:{" "}
                    <code className="docs-cmd">!tgnew F5</code>. Groups are
                    named after their grid cell.
                  </>
                ),
              },
              {
                cmd: "!tgadd <group> <name>",
                desc: "Add a player: online players by name, offline players by their BattleMetrics id.",
              },
              { cmd: "!tgremove <group> <name>", desc: "Take a player out of the group." },
              { cmd: "!tgdelete <group>", desc: "Delete the group and its member list." },
              { cmd: "!tgroups", desc: "List every track group with who's online right now." },
            ]}
          />

          <h3>Team</h3>
          <CmdTable
            rows={[
              { cmd: '!promote "name"', desc: "Hand team lead to a teammate (works while the bot holds lead)." },
              { cmd: "!teamtimes", desc: "Toggle online/offline + AFK announcements in team chat (off by default)." },
              { cmd: "!discord", desc: "Print the exact !bind line to paste into a Discord channel." },
              {
                cmd: "!translate <lang> <text>",
                desc: "Translate the text. Non-Latin results go to Discord, because Rust chat is ASCII-only.",
              },
              { cmd: "!help", desc: "List every command you can use, in chat." },
            ]}
          />

          <h3>Roles and trust</h3>
          <p className="docs-note">
            Commands are gated by trust. Anyone in team chat can use{" "}
            <code className="docs-cmd">!pop</code>,{" "}
            <code className="docs-cmd">!time</code>,{" "}
            <code className="docs-cmd">!wipe</code> and{" "}
            <code className="docs-cmd">!help</code>; everything else needs the
            bot owner's trust. Trust is account-wide, applies on every server
            you run and survives wipes; a wipe auth lasts until the map wipes.
            Friends you accept on the dashboard are trusted automatically. An
            admin (granted with <code className="docs-cmd">!admin</code>, or
            the ADMIN chip on the friends panel) can also auth teammates and
            start or stop your bot from a shared dashboard.
          </p>
          <CmdTable
            rows={[
              { cmd: "!trust <name>", desc: "Owner only. Trust a teammate: full commands, every server, survives wipes." },
              { cmd: "!untrust <name>", desc: "Owner only. Drop them from your trusted list (removes admin too)." },
              { cmd: "!admin <name>", desc: "Owner only. Make them an admin: they can !auth teammates and power the bot." },
              { cmd: "!unadmin <name>", desc: "Owner only. Back to trusted." },
              { cmd: "!auth <name>", desc: "Owner or admin. Let a teammate use commands until the map wipes." },
              { cmd: "!unauth <name>", desc: "Owner or admin. Take this wipe's auth back." },
              { cmd: "!bypassauth", desc: "Owner only. Gate off for this wipe: everyone in team chat can use commands." },
              { cmd: "!unbypassauth", desc: "Owner only. Gate back on." },
            ]}
          />
        </section>

        <section id="dashboard" className="docs-section">
          <h2>Live dashboard</h2>
          <p className="docs-note">
            Every running server has a live map page, open it by clicking the
            server's name on the dashboard. It updates itself every couple of
            seconds.
          </p>
          <ul className="docs-alerts">
            <li>
              <strong>Live map</strong>: teammates with their grid positions
              on the real server map, plus labelled monuments. A button under
              the map opens this wipe on RustMaps, for ore and loot.
            </li>
            <li>
              <strong>Tracked panel</strong>: every track group and tracked
              player in one place, alphabetical, with an ALL / ONLINE filter.
              Group cards show who's on (click to expand the full roster);
              offline entries show when they were last seen.
            </li>
            <li>
              <strong>+ Group</strong>: click the chip, then a spot on the
              map, to place a track group there. Clicking a group's map marker
              opens its member editor, the same list the{" "}
              <code className="docs-cmd">!tg</code> commands manage.
            </li>
            <li>
              <strong>Smart switches &amp; TC upkeep</strong>: flip saved
              switches and whole device groups from the browser; monitored
              TCs show their remaining upkeep and material stock.
            </li>
            <li>
              <strong>Command log</strong>: live team chat in the browser.
              Type into it to talk in team chat, or run any{" "}
              <code className="docs-cmd">!command</code> from there.
            </li>
          </ul>
        </section>

        <section id="alerts" className="docs-section">
          <h2>Automatic alerts</h2>
          <p className="docs-note">
            No setup beyond pairing, the bot announces these on its own.
          </p>
          <ul className="docs-alerts">
            <li>
              <strong>Raid alarms</strong>: a triggered Smart Alarm posts
              “Raid Alert” with your alarm's title and message, in team chat
              and Discord. Works even while the bot hibernates.
            </li>
            <li>
              <strong>Deaths</strong>: a teammate dying is announced with the
              grid it happened in.
            </li>
            <li>
              <strong>Join / leave</strong>: teammates going online or
              offline are posted to the bound Discord channel.
            </li>
            <li>
              <strong>Upkeep</strong>: “LOW UPKEEP” when a monitored TC drops
              under an hour, “UPKEEP EXPIRED” when it runs dry.
            </li>
            <li>
              <strong>Housekeeping</strong>: destroyed devices are removed
              automatically; a server wipe clears devices, groups and tracked
              players on its own.
            </li>
            <li>
              <strong>Hibernation</strong>: after 24h with no teammate online
              the bot goes quiet to save resources, and wakes the moment
              someone returns. Raid alarms still come through.
            </li>
          </ul>
        </section>

        <section id="discord" className="docs-section">
          <h2>Discord</h2>
          <ol className="docs-steps">
            <li>
              <strong>Invite the bot</strong> with “Add bot to your Discord” on
              the dashboard. That is the one that puts Rustbot in your own
              Discord; the Discord link in the top bar joins ours.
            </li>
            <li>
              <strong>Bind a channel.</strong> Type{" "}
              <code className="docs-cmd">!discord</code> in team chat, the bot
              answers with the exact <code className="docs-cmd">!bind</code>{" "}
              line to paste into the Discord channel you want. One server per
              channel; <code className="docs-cmd">!switch &lt;server&gt;</code>{" "}
              rebinds a busy one. You need the <strong>Manage Channels</strong>{" "}
              permission in that channel, so nobody else can point it at their
              own server. The owner of the server a channel is already linked
              to, and their officers, can switch it without that permission.
            </li>
          </ol>
          <p className="docs-note">
            Once bound, chat flows both ways: team chat mirrors into the
            channel, plain Discord messages are relayed into team chat as{" "}
            <em>name: text</em>, and every <code className="docs-cmd">!command</code>{" "}
            works from Discord too. The common ones also exist as slash
            commands (<code className="docs-cmd">/pop</code>,{" "}
            <code className="docs-cmd">/upkeep</code>,{" "}
            <code className="docs-cmd">/track</code> …), in a bound channel and
            only there.
          </p>
        </section>

        <section id="notes" className="docs-section">
          <h2>Good to know</h2>
          <ul className="docs-alerts">
            <li>
              Rust chat only renders ASCII, fancy characters in names show up
              as <code className="docs-cmd">?</code> in game. The Discord side
              always gets the real name.
            </li>
            <li>
              In-game replies are capped at 128 characters, so long lists are
              shortened or split.
            </li>
            <li>
              Multi-word item and player names need{" "}
              <code className="docs-cmd">"quotes"</code>.
            </li>
          </ul>
        </section>
      </>
);

// The signed-in page. Unchanged for anyone who is already logged in: app
// header, app footer, and the account's real running limit in the sentence.
const Docs = () => {
  const { token } = useAuth();
  // The running ceiling is per account (a tier can raise it), so the sentence
  // in the body asks rather than hardcoding it. 4 is the stack default and what
  // everyone has today, which makes it the right thing to render while asking.
  const [runningLimit, setRunningLimit] = useState(4);

  useEffect(() => {
    let active = true;
    void getBotLimits(token).then(limits => {
      if (active && limits) setRunningLimit(limits.maxRunningBots);
    });
    return () => { active = false; };
  }, [token]);

  return (
    <div className="content">
      <AppHeader identName="Docs" identSub="what the bot can do" />
      <main className="docs-page">
        <DocsBody runningLimit={runningLimit} />
      </main>
      <AppFooter />
    </div>
  );
};

export default Docs;
