import Header from '../components/DashboardHeader';
import BotTable from '../components/BotTable';
import BotSettings from '../components/BotSettings';
import { useBots } from '../context/BotsContext';
import { useAuth } from '../context/AuthContext';
import { initWebSocket } from '../backendConnection/websocket';
import { getSystemStatus } from '../services/botservices';
import { useEffect, useMemo } from 'react';

const STATUS_POLL_MS = 5000;

const Dashboard = () => {
  const { bots, botsLoaded, applyBotList, toggleBot, setSettingsState, setSystemStatus, systemStatus } = useBots();
  const { token, getBotsFromLogin } = useAuth();

  useEffect(() => {
    // Only seed from the login payload when it HAS something: coming back here
    // (browser Back, or after a reload that landed on another page) the list
    // already lives in the context, and the login bots are long gone with the
    // page. Overwriting with [] is what used to blank the dashboard.
    const fromLogin = getBotsFromLogin();
    if (fromLogin.length > 0) applyBotList(fromLogin);
    // The backend pushes the full list to every session on connect, so a
    // reload refills this on its own.
    initWebSocket(applyBotList, token);

    // The status sign reflects whether the node-bot runtime is up. Poll it on an
    // interval so it stays steady (decoupled from the bot-list websocket).
    let active = true;
    const pollStatus = async () => {
      const running = await getSystemStatus(token);
      if (active) setSystemStatus(running);
    };
    pollStatus();
    const statusTimer = setInterval(pollStatus, STATUS_POLL_MS);

    return () => {
      active = false;
      clearInterval(statusTimer);
    };
  }, []);

  const { ownedBots, sharedBots } = useMemo(() => ({
    ownedBots: bots.filter(bot => bot.isOwner),
    sharedBots: bots.filter(bot => !bot.isOwner),
  }), [bots]);

  return (
    <div className='content'>
      <Header
        isBotSystemOn={systemStatus}
        botCount={bots.length}
        runningCount={bots.filter(bot => bot.running && systemStatus).length}
      />
      <main className="page-main">
        <BotTable
          title="My bots"
          bots={ownedBots}
          loaded={botsLoaded}
          toggleBot={toggleBot}
          onOpenSettings={setSettingsState}
          botSystemOn={systemStatus}
          emptyMessage="No bots yet — pair a server through Rust+ and it will show up here."
          showOwner={false}
          showSettings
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
        <footer className="page-footer">
          <span>Rustbot · Rust+ bot hosting</span>
        </footer>
      </main>
      <BotSettings />
    </div>
  )
};

export default Dashboard;
