import React, { useEffect, useState } from 'react';
import BotForm from "../components/BotFrom";
import BotTable from '../components/BotTable';
import ToggleSwitch from "../components/ToggleSwitch";
import rustLogo from '../assets/rust.jpg';
import { useAuth } from '../context/AuthContext';
import {
  BotData,
  initWebSocket,
  closeWebSocket,
  toggleBot,
  toggleSystem,
  deleteBot,
  initBotData
} from "../services/botservices";



const Dashboard: React.FC = () => {
  const [isBotSystemOn, setIsBotSystemOn] = useState(false);
  const [bots, setBots] = useState<BotData[]>([]);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [selectedBotIndex, setSelectedBotIndex] = useState<number | null>(null);
  const {logout} = useAuth()

  useEffect(() => {
    const token = localStorage.getItem("authToken");
    if (token){
      initWebSocket(setBots, setIsBotSystemOn);
      const fetchInitialBots = async () => {
        const initialBots = await initBotData(token);
        if (initialBots) {
          setBots(initialBots);
      }
    };
      fetchInitialBots();
    }

    return () => {
      closeWebSocket();
    };
  }, []);

  const handleToggleSystem = async () => {
    if (isBotSystemOn) return;
    const success = await toggleSystem();
    if (success) {
      initWebSocket(setBots, setIsBotSystemOn);
    }
  };

  const handleToggleBot = (index: number) => {
    const bot = bots[index];
    toggleBot(bot);
  };

  const handleDelete = (index: number) => {
    setSelectedBotIndex(index);
    setShowDeleteModal(true);
  };

  const handleLogOut = () => {
    logout()
  }

  const confirmDelete = () => {
    if (selectedBotIndex !== null) {
      const bot = bots[selectedBotIndex];
      deleteBot(bot);
      setShowDeleteModal(false);
      setSelectedBotIndex(null);
    }
  };

  return (
    <div className="content">
      <div id="dashboard-header">
        <div id='login-header'>
          <img id='login-img' src={rustLogo} alt="" />
          <p className='rustFont'>RUSTBOT</p>
        </div>
        <ToggleSwitch isOn={isBotSystemOn} onToggle={handleToggleSystem} />
        <button id='logout' onClick={ () => handleLogOut()}>Logout</button>
      </div>

      <BotForm/>
      <BotTable
        bots={bots}
        toggleBot={handleToggleBot}
        botSystemOn={isBotSystemOn}
        handleDelete={handleDelete}
      />
      {showDeleteModal && selectedBotIndex !== null && (
        <div className="modal-backdrop">
          <div className="modal">
            <button className="close-button" onClick={() => setShowDeleteModal(false)}>×</button>
            <h3>Do you really want to delete this bot?</h3>
            <p><strong>{bots[selectedBotIndex].botname}</strong> ({bots[selectedBotIndex].name})</p>
            <button className="confirm-button" onClick={confirmDelete}>Confirm</button>
          </div>
        </div>
      )}
    </div>
  );
};

export default Dashboard;
