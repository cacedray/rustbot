import AppHeader from '../components/AppHeader';
import AppFooter from '../components/AppFooter';
import BotTable from '../components/BotTable';
import BotSettings from '../components/BotSettings';
import DiscordMark from '../components/DiscordMark';
import { DISCORD_BOT_INVITE_URL } from '../links';
import { useBots } from '../context/BotsContext';
import { useAuth } from '../context/AuthContext';
import { initWebSocket } from '../backendConnection/websocket';
import { getBotLimits } from '../services/botservices';
import { useBotConnections } from '../hooks/useBotConnections';
import SetupChecklist from '../components/SetupChecklist';
import { useEffect, useMemo, useState } from 'react';

// This is the "add the bot to MY server" invite, not the community server the
// header links to. Both URLs live in links.ts.
const openDiscordInvite = () => {
  window.open(DISCORD_BOT_INVITE_URL, 'discord-invite', 'width=500,height=850');
};

const Dashboard = () => {
  const { bots, botsLoaded, applyBotList, toggleBot, setSettingsState, systemStatus } = useBots();
  const { token, getBotsFromLogin } = useAuth();

  useEffect(() => {
    // Seed from the login payload only when it HAS something: on a remount
    // (browser Back from /admin, /docs or a server's map) the context already
    // holds the live websocket list, while loginBots is stale — and empty after
    // any page load that restored the session from localStorage instead of the
    // form. Overwriting with [] is what used to blank the dashboard.
    const fromLogin = getBotsFromLogin();
    if (fromLogin.length > 0) applyBotList(fromLogin);
    // Fresh socket: the backend pushes the list on connect. Already-open
    // socket: initWebSocket asks it to re-send (see websocket.ts "refresh").
    initWebSocket(applyBotList, token);
  }, []);

  // How many bots this account may run at once. Per account, not a constant: the
  // backend answers with the user's own ceiling (a tier can raise it), and until
  // it does the header simply omits the quota rather than guessing a number.
  const [runningLimit, setRunningLimit] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    void getBotLimits(token).then(limits => {
      if (active && limits) setRunningLimit(limits.maxRunningBots);
    });
    return () => { active = false; };
  }, [token]);

  const { ownedBots, sharedBots } = useMemo(() => ({
    ownedBots: bots.filter(bot => bot.isOwner),
    sharedBots: bots.filter(bot => !bot.isOwner),
  }), [bots]);

  // Rust+ connection state per running bot, for the status column and the
  // setup checklist. Re-asked shortly after any bot is switched on or off.
  const runningKey = bots.filter(bot => bot.running).map(bot => bot.botId).sort().join(',');
  const { connections, supported: connectionsSupported } = useBotConnections(token, runningKey);

  // Counted over OWNED bots, because that is what the limit is scoped to: a bot
  // spends its owner's quota, so one shared with you is on their count, not
  // yours. The "Shared with me" panel below still reports its own running total.
  const runningCount = ownedBots.filter(bot => bot.running && systemStatus).length;
  const runningLabel = runningLimit
    ? `${runningCount} of ${runningLimit} running`
    : `${runningCount} running`;
  const atLimit = runningLimit !== null && runningCount >= runningLimit;

  return (
    <div className='content'>
      <AppHeader
        identName="Dashboard"
        // One flex child, not two: .hdr-ident-sub is a flex row with an 8px gap
        // (the live view's pop meter uses it), and splitting this line into
        // siblings would push that gap into the middle of a sentence.
        identSub={
          <span>
            {bots.length} {bots.length === 1 ? 'server' : 'servers'} ·{' '}
            <span className={atLimit ? 'at-limit' : undefined}>{runningLabel}</span>
          </span>
        }
        actions={
          <button
            id='discord-invite'
            className='ghost-btn'
            type='button'
            onClick={openDiscordInvite}
            title='Puts Rustbot in a Discord server you run, so team chat mirrors there and !commands work from it. Not the Discord link in the bar, which joins ours.'
          >
            <DiscordMark />
            {/* "Add to Discord" read as "join a Discord" to anyone who had not
                already worked out that this is an OAuth invite — and the bar now
                has a link that really does mean that. Naming the bot and whose
                Discord it lands in is the whole fix. Deliberately not "your
                server": in this UI a server is a RUST server, everywhere else. */}
            <span>Add bot to your Discord</span>
          </button>
        }
      />
      <main className="page-main">
        <SetupChecklist
          ownedBots={ownedBots}
          botsLoaded={botsLoaded}
          systemOn={systemStatus}
          connections={connections}
          connectionsSupported={connectionsSupported}
        />
        <BotTable
          title="My bots"
          bots={ownedBots}
          loaded={botsLoaded}
          toggleBot={toggleBot}
          onOpenSettings={setSettingsState}
          botSystemOn={systemStatus}
          emptyMessage="No bots yet, pair a server through Rust+ and it will show up here."
          showOwner={false}
          showSettings
          runningLimit={runningLimit}
          connections={connections}
        />
        <BotTable
          title="Shared with me"
          bots={sharedBots}
          loaded={botsLoaded}
          toggleBot={toggleBot}
          onOpenSettings={setSettingsState}
          botSystemOn={systemStatus}
          emptyMessage="No bots have been shared with you."
          showOwner
          showSettings={false}
          connections={connections}
        />
      </main>
      <BotSettings />
      <AppFooter />
    </div>
  )
};

export default Dashboard;
