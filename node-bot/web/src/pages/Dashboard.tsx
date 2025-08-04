import BotForm from "../components/BotFrom";
import React, { useState } from 'react';
import BotTable from '../components/BotTable';
import ToggleSwitch from "../components/ToggleSwitch";
import rustLogo from '../assets/rust.jpg';

const Dashboard: React.FC = () => {
  const socket = new WebSocket('ws://localhost:7090')

  socket.addEventListener('open', function (event) {
    console.log('Connected to WebSocket server');
  });
  
  socket.addEventListener('message', function (event) {
    console.log('Message from server:', event.data);
  });

  const [isBotSystemOn, setIsBotSystemOn] = useState(true);
  const [bots, setBots] = useState<any[]>([]);

  const toggleSystem = () => setIsBotSystemOn(!isBotSystemOn);
  const addBot = (bot: any) => {
    setBots([...bots, bot]);
  };

  const toggleBot = (index: number) => {
    setBots(prevBots =>
      prevBots.map((bot, i) =>
        i === index ? { ...bot, status: !bot.status } : bot
      )
    );
  };

  return(
    <div className="content">
      <div id="dashboard-header">
        <div id='login-header'>
          <img id='login-img' src={rustLogo} alt="" />
          <p className='rustFont'>RUSTBOT</p>
        </div>
        <ToggleSwitch isOn = {isBotSystemOn} onToggle={toggleSystem}/>
      </div>
    
      <BotForm onAdd={addBot}></BotForm>
      <BotTable 
        bots={bots} 
        toggleBot={toggleBot} 
        botSystemOn={isBotSystemOn}
      />
    </div>
  );
};

export default Dashboard;