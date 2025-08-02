import BotForm from "../components/BotFrom";
import React, { useState } from 'react';
import BotTable from '../components/BotTable';

const Dashboard: React.FC = () => {
  const [isBotSystemOn, setIsBotSystemOn] = useState(true);
  const toggleSystem = () => setIsBotSystemOn(!isBotSystemOn);
  const [bots, setBots] = useState<any[]>([]);
  const addBot = (bot: any) => {
    setBots([...bots, bot]);
  };

  return(
    <div className="content">
      <BotForm onAdd={addBot}></BotForm>
      <BotTable bots={bots} toggleBot={toggleSystem} botSystemOn={isBotSystemOn}></BotTable>
    </div>
  );
};

export default Dashboard;