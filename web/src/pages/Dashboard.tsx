import AppHeader from '../components/AppHeader';
import AppFooter from '../components/AppFooter';
import BotTable from '../components/BotTable';
import BotSettings from '../components/BotSettings';
import { useBots } from '../context/BotsContext';
import { useAuth } from '../context/AuthContext';
import { initWebSocket } from '../backendConnection/websocket';
import { getBotLimits } from '../services/botservices';
import { useEffect, useMemo, useState } from 'react';

// OAuth2 invite URL for the shared Rust+ Discord bot. The client id is public;
// override via VITE_DISCORD_INVITE_URL if the bot application ever changes.
// Permissions 68608 = View Channels + Send Messages + Read Message History.
const DISCORD_INVITE_URL =
  import.meta.env.VITE_DISCORD_INVITE_URL ||
  'https://discord.com/api/oauth2/authorize?client_id=1357714226818453707&scope=bot&permissions=68608';

const openDiscordInvite = () => {
  window.open(DISCORD_INVITE_URL, 'discord-invite', 'width=500,height=850');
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

  // Counted over OWNED bots, because that is what the limit is scoped to: a bot
  // spends its owner's quota, so one shared with you is on their count, not
  // yours. The "Shared with me" panel below still reports its own running total.
  const runningCount = ownedBots.filter(bot => bot.running && systemStatus).length;
  const runningLabel = runningLimit
    ? `${runningCount} of ${runningLimit} running`
    : `${runningCount} running`;

  return (
    <div className='content'>
      <AppHeader
        identName="Dashboard"
        identSub={`${bots.length} ${bots.length === 1 ? 'server' : 'servers'} · ${runningLabel}`}
        actions={
          <button
            id='discord-invite'
            className='ghost-btn'
            type='button'
            onClick={openDiscordInvite}
            title='Add the Discord bot to your server'
          >
            <svg width="15" height="15" viewBox="0 0 127.14 96.36" fill="currentColor" aria-hidden="true">
              <path d="M107.7,8.07A105.15,105.15,0,0,0,81.47,0a72.06,72.06,0,0,0-3.36,6.83A97.68,97.68,0,0,0,49,6.83,72.37,72.37,0,0,0,45.64,0,105.89,105.89,0,0,0,19.39,8.09C2.79,32.65-1.71,56.6.54,80.21h0A105.73,105.73,0,0,0,32.71,96.36,77.7,77.7,0,0,0,39.6,85.25a68.42,68.42,0,0,1-10.85-5.18c.91-.66,1.8-1.34,2.66-2a75.57,75.57,0,0,0,64.32,0c.87.71,1.76,1.39,2.66,2a68.68,68.68,0,0,1-10.87,5.19,77,77,0,0,0,6.89,11.1A105.25,105.25,0,0,0,126.6,80.22h0C129.24,52.84,122.09,29.11,107.7,8.07ZM42.45,65.69C36.18,65.69,31,60,31,53s5-12.74,11.43-12.74S54,46,53.89,53,48.84,65.69,42.45,65.69Zm42.24,0C78.41,65.69,73.25,60,73.25,53s5-12.74,11.44-12.74S96.23,46,96.12,53,91.08,65.69,84.69,65.69Z" />
            </svg>
            <span>Add to Discord</span>
          </button>
        }
      />
      <main className="page-main">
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
        />
      </main>
      <BotSettings />
      <AppFooter />
    </div>
  )
};

export default Dashboard;
