import React from 'react';
import ToggleSwitch from './ToggleSwitch';

interface Bot {
    botname: string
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
    <table className="bot-table">
        <thead>
            <tr>
                <th>Botname</th>
                <th>Servername</th>
                <th>Status</th>
                <th>On/Off</th>
            </tr>
        </thead>
        <tbody>
            {bots.map((bot, index) => (
                <tr key={index} className={bot.status && botSystemOn ? 'bot-row on' : 'bot-row off'}>
                <td>{bot.botname}</td>
                <td>{bot.name}</td>
                <td>{bot.status && botSystemOn ? 'On' : 'Off'}</td>
                <td className="table-switch">
                    <ToggleSwitch isOn={bot.status && botSystemOn} onToggle={() => botSystemOn && toggleBot(index)} />
                </td>
            </tr>
            ))}
        </tbody>
    </table>
  );
};

export default BotTable;
