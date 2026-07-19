import Header from '../components/DashboardHeader';
import BotTable from '../components/BotTable';
import BotSettings from '../components/BotSettings';
import { useBots } from '../context/BotsContext';
import { useAuth } from '../context/AuthContext';
import { initWebSocket } from '../backendConnection/websocket';
import { useEffect, useMemo } from 'react';

const Dashboard = () => {
  const { bots, toggleBot, setSettingsState, setBots, systemStatus } = useBots();
  const { token, getBotsFromLogin } = useAuth();

  useEffect(() => {
    // Seed from the login payload only when the list is empty: on a remount
    // (browser back from /admin or /docs) the context already holds the live
    // websocket list, while loginBots is stale — and empty after any page
    // load that restored the session from localStorage instead of the form.
    setBots(prev => (prev.length ? prev : getBotsFromLogin()));
    initWebSocket(setBots, token);
  }, []);

  const { ownedBots, sharedBots } = useMemo(() => ({
    ownedBots: bots.filter(bot => bot.isOwner),
    sharedBots: bots.filter(bot => !bot.isOwner),
  }), [bots]);

  return (
    <div className='content'>
      <Header />
      <main className="page-main">
        <BotTable
          title="My bots"
          bots={ownedBots}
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
