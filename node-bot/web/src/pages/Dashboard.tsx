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

  const connectWebSocket = () => {
    if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN) return;

    const socket = new WebSocket('ws://localhost:7090');
    socketRef.current = socket;

    socket.addEventListener('open', () => {
      console.log('WebSocket connected');
      setIsBotSystemOn(true);

      if (reconnectInterval.current) {
        clearInterval(reconnectInterval.current);
        reconnectInterval.current = null;
      }
    });

    socket.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data);
        console.log(data)

        const botArray: BotData[] = Object.entries(data).map(([botname, attrs]: any) => ({
          botname,
          name: botname,
          status: attrs.running,
          ...attrs,
        }));
        setBots(botArray);
      } catch (err) {
        console.error('Fehler beim Parsen der Botdaten:', err);
      }
    });

    socket.addEventListener('close', () => {
      console.log('WebSocket connection lost');
      setIsBotSystemOn(false);
      attemptReconnect();
    });

    socket.addEventListener('error', (err) => {
      console.error('WebSocket error:', err);
      socket.close();
    });
  };

  const attemptReconnect = () => {
    if (!reconnectInterval.current) {
      reconnectInterval.current = setInterval(() => {
        console.log('🔄 Reconnecting WebSocket...');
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

  const sendCommand = async (endpoint: string, payload: any) => {
    try {
      const link = `http://localhost:2266/bots/${endpoint}`
      console.log(link + JSON.stringify(payload))
      const res = await fetch(link, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        console.error(`Fehler bei POST /${endpoint}:`, await res.text());
      } else {
        console.log(`POST /${endpoint} erfolgreich:`, await res.json());
      }
    } catch (err) {
      console.error(`Netzwerkfehler bei POST /${endpoint}:`, err);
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
    console.log("This button is useless")
  };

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
      />
    </div>
  );
};

export default Dashboard;
