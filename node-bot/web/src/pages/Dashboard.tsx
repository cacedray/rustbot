import React, { useEffect, useRef, useState } from 'react';
import BotForm from "../components/BotFrom";
import BotTable from '../components/BotTable';
import ToggleSwitch from "../components/ToggleSwitch";
import rustLogo from '../assets/rust.jpg';

interface BotData {
  botname: string;
  name: string;
  status: boolean;
  ip: string;
  port: string;
  steamId: string;
  token: string;
}

const Dashboard: React.FC = () => {
  const [isBotSystemOn, setIsBotSystemOn] = useState(false);
  const [bots, setBots] = useState<BotData[]>([]);
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectInterval = useRef<NodeJS.Timeout | null>(null);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [selectedBotIndex, setSelectedBotIndex] = useState<number | null>(null);

  const connectWebSocket = () => {
    if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN) return;

    const socket = new WebSocket('ws://localhost:7090');
    socketRef.current = socket;

    socket.addEventListener('open', () => {
      setIsBotSystemOn(true);

      if (reconnectInterval.current) {
        clearInterval(reconnectInterval.current);
        reconnectInterval.current = null;
      }
    });

    socket.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data);

        const botArray: BotData[] = Object.entries(data).map(([botname, attrs]: any) => ({
          botname,
          name: botname,
          status: attrs.running,
          ...attrs,
        }));
        setBots(botArray);
      } catch (err) {
      }
    });

    socket.addEventListener('close', () => {
      setIsBotSystemOn(false);
      attemptReconnect();
    });

    socket.addEventListener('error', () => {
      socket.close();
    });
  };

  const attemptReconnect = () => {
    if (!reconnectInterval.current) {
      reconnectInterval.current = setInterval(() => {
        connectWebSocket();
      }, 5000);
    }
  };

  useEffect(() => {
    connectWebSocket();

    return () => {
      socketRef.current?.close();
      if (reconnectInterval.current) {
        clearInterval(reconnectInterval.current);
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowDeleteModal(false);
        setSelectedBotIndex(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const sendCommand = async (endpoint: string, payload: any) => {
    try {
      const link = `http://localhost:2266/bots/${endpoint}`
      const res = await fetch(link, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
      }
    } catch (err) {
    }
  };

  const toggleBot = (index: number) => {
    const bot = bots[index];
    const endpoint = bot.status ? 'stop' : 'start';
    const payload = { botId: bot.botname };
    sendCommand(endpoint, payload);
  };

  //fix needed
  const toggleSystem = () => {
  };

  const confirmDelete = () => {
    if (selectedBotIndex !== null) {
      const bot = bots[selectedBotIndex];
      const payload = { botId: bot.botname };
      sendCommand('delete', payload);
      setShowDeleteModal(false);
      setSelectedBotIndex(null);
    }
  };

  const handleDelete = (index: number) =>{
    setSelectedBotIndex(index);
    setShowDeleteModal(true);
  } 

  return (
    <div className="content">
      <div id="dashboard-header">
        <div id='login-header'>
          <img id='login-img' src={rustLogo} alt="" />
          <p className='rustFont'>RUSTBOT</p>
        </div>
        <ToggleSwitch isOn={isBotSystemOn} onToggle={toggleSystem} />
      </div>

      <BotForm sendCommand={sendCommand} />
      <BotTable
        bots={bots}
        toggleBot={toggleBot}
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
