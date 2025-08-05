import React from 'react';
import ToggleSwitch from './ToggleSwitch';

interface Bot {
    botname: string
    name: string;
    status: boolean;
    ownerName?: string
}

interface BotTableProps {
    bots: Bot[];
    toggleBot: (index: number) => void;
    botSystemOn: boolean;
    handleDelete: (index: number) => void;
}

const BotTable: React.FC<BotTableProps> = ({ bots, toggleBot, botSystemOn, handleDelete }) => {

    return (
        <table className="bot-table">
            <thead>
                <tr>
                    <th>Botname</th>
                    <th>Servername</th>
                    <th>Owner</th>
                    <th className='table_toggle_button'>On/Off</th>
                    <th></th>
                </tr>
            </thead>
            <tbody>
                {bots.map((bot, index) => (
                    <tr key={index} className={bot.status && botSystemOn ? 'bot-row on' : 'bot-row off'}>
                    <td>{bot.botname}</td>
                    <td>{bot.name}</td>
                    <td>{bot.ownerName || 'Loading...'}</td>
                    <td className="table-switch table_toggle_button">
                        <ToggleSwitch isOn={bot.status && botSystemOn} onToggle={() => botSystemOn && toggleBot(index)} />
                    </td>
                    <td>
                        <svg
                            className="delete-icon"
                            onClick={() => handleDelete(index)}
                            xmlns="http://www.w3.org/2000/svg"
                            width="3vh"
                            height="3vh"
                            viewBox="0 0 24 24"
                        >
                            <path d="M 10.806641 2 C 10.289641 2 9.7956875 2.2043125 9.4296875 2.5703125 L 9 3 L 4 3 A 1.0001 1.0001 0 1 0 4 5 L 20 5 A 1.0001 1.0001 0 1 0 20 3 L 15 3 L 14.570312 2.5703125 C 14.205312 2.2043125 13.710359 2 13.193359 2 L 10.806641 2 z M 4.3652344 7 L 5.8925781 20.263672 C 6.0245781 21.253672 6.877 22 7.875 22 L 16.123047 22 C 17.121047 22 17.974422 21.254859 18.107422 20.255859 L 19.634766 7 L 4.3652344 7 z" />
                        </svg>
                    </td>
                </tr>
                ))}
            </tbody>
        </table>
    );
};

export default BotTable;
