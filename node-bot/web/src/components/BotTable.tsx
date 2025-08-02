import React from 'react';
import ToggleSwitch from './ToggleSwitch';

interface Bot {
  name: string;
  status: boolean;
}

interface BotTableProps {
  bots: Bot[];
  toggleBot: (index: number) => void;
  botSystemOn: boolean;
}

const BotTable: React.FC<BotTableProps> = ({ bots, toggleBot, botSystemOn }) => {
  return (
    <table className="">
      <thead>
        <tr>
          <th className="">Servername</th>
          <th className="">Status</th>
          <th className="">On/Off</th>
        </tr>
      </thead>
      <tbody>
        {bots.map((bot, index) => (
          <tr key={index} className={bot.status ? 'bg-green-100' : 'bg-red-100'}>
            <td className="">{bot.name}</td>
            <td className="">{bot.status ? 'On' : 'Off'}</td>
            <td className="">
              <ToggleSwitch isOn={bot.status} onToggle={() => botSystemOn && toggleBot(index)} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

export default BotTable;
