import React from 'react';
import { useNavigate } from 'react-router-dom';
import Switch from './Switch';
import { BotData, TOKEN } from '../types';
import { useAuth } from '../context/AuthContext';
import type { BotConnections } from '../services/botservices';
import { connView } from '../utils/rustplusStatus';

interface BotTableProps {
    title: string;
    bots: BotData[];
    /** False until a server list has actually arrived — "no bots" is a claim,
     *  and making it before the websocket answers is a lie. */
    loaded: boolean;
    toggleBot: (bot: BotData, token: TOKEN) => void;
    botSystemOn: boolean;
    onOpenSettings: (bot: BotData) => void;
    emptyMessage: string;
    showOwner?: boolean;
    showSettings?: boolean;
    /** How many of these may run at once. Set on the owner's own bots (the quota
     *  is theirs); left out for bots shared with them, which count against the
     *  owner instead. null until the backend has answered. */
    runningLimit?: number | null;
    /** Rust+ connection state per running bot (GET /bots/connections). A bot
     *  missing from it, or an older backend that sends nothing, keeps the plain
     *  Running/Stopped indicator. */
    connections?: BotConnections;
}

// Status cell tone -> indicator class. "need" is the accent: the user has to do
// something. Everything else stays as quiet as the plain Running/Stopped pair.
const TONE_CLASS = { ok: 'on', need: 'need', neutral: 'off', quiet: 'wait' } as const;

const SettingsIcon: React.FC<{ onClick: () => void }> = ({ onClick }) => (
    <button type="button" className="bot-settings-btn" title="Bot settings" onClick={onClick}>
        <svg className='bot-settings-icon' height="16" width="16" version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 478.703 478.703" xmlSpace="preserve" aria-hidden="true">
            <path d="M454.2,189.101l-33.6-5.7c-3.5-11.3-8-22.2-13.5-32.6l19.8-27.7c8.4-11.8,7.1-27.9-3.2-38.1l-29.8-29.8 c-5.6-5.6-13-8.7-20.9-8.7c-6.2,0-12.1,1.9-17.1,5.5l-27.8,19.8c-10.8-5.7-22.1-10.4-33.8-13.9l-5.6-33.2 c-2.4-14.3-14.7-24.7-29.2-24.7h-42.1c-14.5,0-26.8,10.4-29.2,24.7l-5.8,34c-11.2,3.5-22.1,8.1-32.5,13.7l-27.5-19.8 c-5-3.6-11-5.5-17.2-5.5c-7.9,0-15.4,3.1-20.9,8.7l-29.9,29.8c-10.2,10.2-11.6,26.3-3.2,38.1l20,28.1 c-5.5,10.5-9.9,21.4-13.3,32.7l-33.2,5.6c-14.3,2.4-24.7,14.7-24.7,29.2v42.1c0,14.5,10.4,26.8,24.7,29.2l34,5.8 c3.5,11.2,8.1,22.1,13.7,32.5l-19.7,27.4c-8.4,11.8-7.1,27.9,3.2,38.1l29.8,29.8c5.6,5.6,13,8.7,20.9,8.7c6.2,0,12.1-1.9,17.1-5.5 l28.1-20c10.1,5.3,20.7,9.6,31.6,13l5.6,33.6c2.4,14.3,14.7,24.7,29.2,24.7h42.2c14.5,0,26.8-10.4,29.2-24.7l5.7-33.6 c11.3-3.5,22.2-8,32.6-13.5l27.7,19.8c5,3.6,11,5.5,17.2,5.5l0,0c7.9,0,15.3-3.1,20.9-8.7l29.8-29.8c10.2-10.2,11.6-26.3,3.2-38.1 l-19.8-27.8c5.5-10.5,10.1-21.4,13.5-32.6l33.6-5.6c14.3-2.4,24.7-14.7,24.7-29.2v-42.1 C478.9,203.801,468.5,191.501,454.2,189.101z M451.9,260.401c0,1.3-0.9,2.4-2.2,2.6l-42,7c-5.3,0.9-9.5,4.8-10.8,9.9 c-3.8,14.7-9.6,28.8-17.4,41.9c-2.7,4.6-2.5,10.3,0.6,14.7l24.7,34.8c0.7,1,0.6,2.5-0.3,3.4l-29.8,29.8c-0.7,0.7-1.4,0.8-1.9,0.8 c-0.6,0-1.1-0.2-1.5-0.5l-34.7-24.7c-4.3-3.1-10.1-3.3-14.7-0.6c-13.1,7.8-27.2,13.6-41.9,17.4c-5.2,1.3-9.1,5.6-9.9,10.8l-7.1,42 c-0.2,1.3-1.3,2.2-2.6,2.2h-42.1c-1.3,0-2.4-0.9-2.6-2.2l-7-42c-0.9-5.3-4.8-9.5-9.9-10.8c-14.3-3.7-28.1-9.4-41-16.8 c-2.1-1.2-4.5-1.8-6.8-1.8c-2.7,0-5.5,0.8-7.8,2.5l-35,24.9c-0.5,0.3-1,0.5-1.5,0.5c-0.4,0-1.2-0.1-1.9-0.8l-29.8-29.8 c-0.9-0.9-1-2.3-0.3-3.4l24.6-34.5c3.1-4.4,3.3-10.2,0.6-14.8c-7.8-13-13.8-27.1-17.6-41.8c-1.4-5.1-5.6-9-10.8-9.9l-42.3-7.2 c-1.3-0.2-2.2-1.3-2.2-2.6v-42.1c0-1.3,0.9-2.4,2.2-2.6l41.7-7c5.3-0.9,9.6-4.8,10.9-10c3.7-14.7,9.4-28.9,17.1-42 c2.7-4.6,2.4-10.3-0.7-14.6l-24.9-35c-0.7-1-0.6-2.5,0.3-3.4l29.8-29.8c0.7-0.7,1.4-0.8,1.9-0.8c0.6,0,1.1,0.2,1.5,0.5l34.5,24.6 c4.4,3.1,10.2,3.3,14.8,0.6c13-7.8,27.1-13.8,41.8-17.6c5.1-1.4,9-5.6,9.9-10.8l7.2-42.3c0.2-1.3,1.3-2.2,2.6-2.2h42.1 c1.3,0,2.4,0.9,2.6,2.2l7,41.7c0.9,5.3,4.8,9.6,10,10.9c15.1,3.8,29.5,9.7,42.9,17.6c4.6,2.7,10.3,2.5,14.7-0.6l34.5-24.8 c0.5-0.3,1-0.5,1.5-0.5c0.4,0,1.2,0.1,1.9,0.8l29.8,29.8c0.9,0.9,1,2.3,0.3,3.4l-24.7,34.7c-3.1,4.3-3.3,10.1-0.6,14.7 c7.8,13.1,13.6,27.2,17.4,41.9c1.3,5.2,5.6,9.1,10.8,9.9l42,7.1c1.3,0.2,2.2,1.3,2.2,2.6v42.1H451.9z"></path>
            <path d="M239.4,136.001c-57,0-103.3,46.3-103.3,103.3s46.3,103.3,103.3,103.3s103.3-46.3,103.3-103.3S296.4,136.001,239.4,136.001 z M239.4,315.601c-42.1,0-76.3-34.2-76.3-76.3s34.2-76.3,76.3-76.3s76.3,34.2,76.3,76.3S281.5,315.601,239.4,315.601z"></path>
        </svg>
    </button>
);

const BotTable: React.FC<BotTableProps> = ({ title, bots, loaded, toggleBot, botSystemOn, onOpenSettings, emptyMessage, showOwner = true, showSettings = true, runningLimit = null, connections }) => {
    const { token } = useAuth();
    const navigate = useNavigate();

    const runningCount = bots.filter(bot => bot.running && botSystemOn).length;
    // At the ceiling the count is the thing to notice: the next Start is going to
    // be refused, and this is where the number that explains it already lives.
    const atLimit = runningLimit !== null && runningCount >= runningLimit;

    return (
        <section className="panel">
            <div className="panel-head">
                <h2 className="panel-title">{title}</h2>
                <span
                    className={`panel-meta${atLimit ? ' at-limit' : ''}`}
                    title={runningLimit ? `You can run ${runningLimit} bots at the same time. Stop one to start another.` : undefined}
                >
                    {bots.length} {bots.length === 1 ? 'server' : 'servers'} ·{' '}
                    {runningLimit ? `${runningCount} of ${runningLimit} running` : `${runningCount} running`}
                </span>
            </div>
            {bots.length === 0 ? (
                <p className="empty-note">{loaded ? emptyMessage : 'loading your servers…'}</p>
            ) : (
                    <table className="data-table bot-table">
                        <thead>
                            <tr>
                                <th className="bt-name">Server</th>
                                {showOwner && <th className="bt-owner">Owner</th>}
                                <th className="bt-status">Status</th>
                                <th className="bt-toggle">Power</th>
                                <th className="bt-map" aria-label="live map"></th>
                                {showSettings && <th className="bt-actions" aria-label="actions"></th>}
                            </tr>
                        </thead>
                        <tbody>
                            {bots.map((bot) => {
                                const isOn = bot.running && botSystemOn;
                                // Only a running bot has a connection worth describing; a
                                // stopped one is just Stopped, whatever was last reported.
                                const conn = isOn ? connView(connections?.[bot.botId]?.state) : null;
                                const needsUser = conn?.tone === 'need';
                                return (
                                    <tr key={bot.botId} className={`bot-row${isOn ? ' running' : ''}${needsUser ? ' needs-user' : ''}`}>
                                        <td className="bt-name">
                                            {/* The name is the way in — same destination as the Map button. */}
                                            <button
                                                type="button"
                                                className="link-btn"
                                                title="Open the live server map"
                                                onClick={() => navigate(`/servers/${bot.botId}`)}
                                            >
                                                {bot.serverName}
                                            </button>
                                            {bot.serverIp && (<span className="bot-info-icon" title={`IP: ${bot.serverIp}`}>?</span>)}
                                            {/* A state the user has to fix says what to do, right
                                                under the name, not only on hover. */}
                                            {needsUser && conn && <span className="bt-conn-note">{conn.text}</span>}
                                        </td>
                                        {showOwner && <td className="bt-owner">{bot.ownerName || 'Unknown'}</td>}
                                        <td className="bt-status">
                                            <span
                                                className={`status-ind ${conn ? TONE_CLASS[conn.tone] : isOn ? 'on' : 'off'}`}
                                                title={conn?.text || undefined}
                                            >
                                                <span className="status-dot" />
                                                {conn ? conn.label : isOn ? 'Running' : 'Stopped'}
                                            </span>
                                        </td>
                                        <td className="bt-toggle">
                                            <div className="bt-toggle-wrap">
                                                <Switch
                                                    isOn={isOn}
                                                    disabled={!botSystemOn}
                                                    onToggle={() => toggleBot(bot, token)}
                                                />
                                            </div>
                                        </td>
                                        <td className="bt-map">
                                            <button
                                                type="button"
                                                className="ghost-btn bt-map-btn"
                                                title="Live server map"
                                                onClick={() => navigate(`/servers/${bot.botId}`)}
                                            >
                                                Map
                                            </button>
                                        </td>
                                        {showSettings && (
                                            <td className="bt-actions">
                                                <SettingsIcon onClick={() => onOpenSettings(bot)} />
                                            </td>
                                        )}
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
            )}
        </section>
    );
};

export default BotTable;
