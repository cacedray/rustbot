import Header from '../components/DashboardHeader';
import BotForm from '../components/BotFrom';
import BotTable from '../components/BotTable';
import BotSettings from '../components/BotSettings';
import { useBots } from '../context/BotsContext';
import { useAuth } from '../context/AuthContext';
import { initWebSocket } from '../backendConnection/websocket';
import { useEffect } from 'react';

const Dashboard = () => {
  const { bots, addBot, toggleBot, setSettingsState, setBots, setSystemStatus, systemStatus } = useBots();
  const { token, user, getBotsFromLogin, logout } = useAuth();

  useEffect(() => {
    setBots(getBotsFromLogin());
    initWebSocket(setBots, setSystemStatus, token);
  }, []);

  return (
    <div className='content'>
      <Header user={user} isBotSystemOn={systemStatus} handleLogOut={logout} />
      <BotForm submit={addBot} />
      <BotTable bots={bots} toggleBot={toggleBot} onOpenSettings={setSettingsState} botSystemOn={systemStatus} />
      <BotSettings />
    </div>
  )
};

export default Dashboard;