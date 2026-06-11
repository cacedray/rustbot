import Header from '../components/DashboardHeader';
import BotForm from '../components/BotFrom';
import BotTable from '../components/BotTable';
import BotSettings from '../components/BotSettings';
import { useBots } from '../context/BotsContext';
import { useAuth } from '../context/AuthContext';
import { initWebSocket } from '../backendConnection/websocket';
import { getSystemStatus } from '../services/botservices';
import { useEffect, useMemo } from 'react';

const STATUS_POLL_MS = 5000;

const Dashboard = () => {
  const { bots, addBot, toggleBot, setSettingsState, setBots, setSystemStatus, systemStatus } = useBots();
  const { token, user, getBotsFromLogin, logout } = useAuth();

  useEffect(() => {
    setBots(getBotsFromLogin());
    initWebSocket(setBots, token);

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
      <Header user={user} isBotSystemOn={systemStatus} handleLogOut={logout} />
      <BotForm submit={addBot} />
      <BotTable
        title="My Bots"
        bots={ownedBots}
        toggleBot={toggleBot}
        onOpenSettings={setSettingsState}
        botSystemOn={systemStatus}
        emptyMessage="You don't own any bots yet. Add one above."
        showOwner={false}
        showSettings
      />
      <BotTable
        title="Shared With Me"
        bots={sharedBots}
        toggleBot={toggleBot}
        onOpenSettings={setSettingsState}
        botSystemOn={systemStatus}
        emptyMessage="No bots have been shared with you."
        showOwner
        showSettings={false}
      />
      <BotSettings />
    </div>
  )
};

export default Dashboard;