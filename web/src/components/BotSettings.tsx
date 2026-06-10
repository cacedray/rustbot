import { useBots } from "../context/BotsContext";
import { useAuth } from "../context/AuthContext";
import { useState } from 'react';

type DeleteTarget = {
  type: "bot" | "user" | "dc",
  user?: string
};

const BotSettings: React.FC = () => {
  const { token } = useAuth();
  const [dcIP, setDcIP] = useState<string>("");
  const [dcChannel, setDcChannel] = useState<string>("");
  const [usernameInput, setUsernameInput] = useState<string>("");
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);

  const { settingsState, setBots, setSettingsState, removeBot, removeUser, addUser } = useBots();

  const closeSettings = () => setSettingsState(null);

  const handleDelete = (type: DeleteTarget["type"], user?: string) => {
    if (!settingsState) return;
    setDeleteTarget({ type, user });
  };

  // Optimistically patch a bot's whitelist in both the table list and the open
  // modal (which renders from settingsState, not from bots).
  const patchAddedUsers = (botId: string, addedUsers: string[]) => {
    setBots(prevBots =>
      prevBots.map(bot => (bot.botId === botId ? { ...bot, addedUsers } : bot))
    );
    setSettingsState(prev =>
      prev && prev.botId === botId ? { ...prev, addedUsers } : prev
    );
  };

  const addUserPermission = () => {
    if (!settingsState || !usernameInput.trim()) return;
    const username = usernameInput.trim();

    addUser(settingsState.botId, username, token);
    patchAddedUsers(settingsState.botId, [...settingsState.addedUsers, username]);
    setUsernameInput('');
  };

  const addDC = () => {
    //TODO addDC
  };

  const removeDc = () => {
    //TODO addDC
  };

  const handleConfim = () => {
    if (!deleteTarget || !settingsState) return;
    switch (deleteTarget.type) {
      case "bot":
        removeBot(settingsState.botId, token);
        break;
      case "user":
        if (deleteTarget.user) {
          removeUser(settingsState.botId, deleteTarget.user, token);
          patchAddedUsers(
            settingsState.botId,
            settingsState.addedUsers.filter(u => u !== deleteTarget.user)
          );
        }
        break;
      case "dc":
        removeDc();
        break;
      default:
        console.warn("Unknown delete target type");
    }
    setDeleteTarget(null);
  }

  return (
    <div>
      {settingsState !== null && (
        <div className="modal-backdrop">
          <div className='settings-modal'>
            <button className="close-button" onClick={() => closeSettings()}>×</button>
            <div className='bot-settings-header'>
              <div className='flex'>
                <h2>{settingsState.serverName}</h2>
                {settingsState.serverIp && (<span className="bot-info-icon" title={`IP: ${settingsState.serverIp}`}>?</span>)}
              </div>
              <h3>Owner: {settingsState.ownerName}</h3>
            </div>
            <div className='bot-settings-whitelist'>
              <h3>Whitelist Settings</h3>
              <div className="whitelist-box">
                {settingsState.addedUsers?.length > 0 ? (
                  <ul>
                    {settingsState.addedUsers.map((user, i) => (
                      <li key={i} className="whitelist-entry">
                        <span>{user}</span>
                        <button className="remove-btn" onClick={() => handleDelete("user", user)}>x</button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="whitelist-empty">
                    <p>Add users down below</p>
                  </div>
                )}
              </div>

              <div className="whitelist-add">
                <input
                  name='add_user'
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder="Add user..."
                />
                <button onClick={() => addUserPermission()}>ADD</button>
              </div>
            </div>
            <div className='bot-settings-discord'>
              <h3>
                <svg xmlns="http://www.w3.org/2000/svg" xmlnsXlink="http://www.w3.org/1999/xlink" width="3vh" height="3vh" viewBox="0 -28.5 256 256" version="1.1" preserveAspectRatio="xMidYMid">
                  <path xmlns="http://www.w3.org/2000/svg" d="M216.856339,16.5966031 C200.285002,8.84328665 182.566144,3.2084988 164.041564,0 C161.766523,4.11318106 159.108624,9.64549908 157.276099,14.0464379 C137.583995,11.0849896 118.072967,11.0849896 98.7430163,14.0464379 C96.9108417,9.64549908 94.1925838,4.11318106 91.8971895,0 C73.3526068,3.2084988 55.6133949,8.86399117 39.0420583,16.6376612 C5.61752293,67.146514 -3.4433191,116.400813 1.08711069,164.955721 C23.2560196,181.510915 44.7403634,191.567697 65.8621325,198.148576 C71.0772151,190.971126 75.7283628,183.341335 79.7352139,175.300261 C72.104019,172.400575 64.7949724,168.822202 57.8887866,164.667963 C59.7209612,163.310589 61.5131304,161.891452 63.2445898,160.431257 C105.36741,180.133187 151.134928,180.133187 192.754523,160.431257 C194.506336,161.891452 196.298154,163.310589 198.110326,164.667963 C191.183787,168.842556 183.854737,172.420929 176.223542,175.320965 C180.230393,183.341335 184.861538,190.991831 190.096624,198.16893 C211.238746,191.588051 232.743023,181.531619 254.911949,164.955721 C260.227747,108.668201 245.831087,59.8662432 216.856339,16.5966031 Z M85.4738752,135.09489 C72.8290281,135.09489 62.4592217,123.290155 62.4592217,108.914901 C62.4592217,94.5396472 72.607595,82.7145587 85.4738752,82.7145587 C98.3405064,82.7145587 108.709962,94.5189427 108.488529,108.914901 C108.508531,123.290155 98.3405064,135.09489 85.4738752,135.09489 Z M170.525237,135.09489 C157.88039,135.09489 147.510584,123.290155 147.510584,108.914901 C147.510584,94.5396472 157.658606,82.7145587 170.525237,82.7145587 C183.391518,82.7145587 193.761324,94.5189427 193.539891,108.914901 C193.539891,123.290155 183.391518,135.09489 170.525237,135.09489 Z" fill="#5865F2" fillRule="nonzero"></path>
                </svg>
                <p>Discord Settings</p>
                <svg xmlns="http://www.w3.org/2000/svg" xmlnsXlink="http://www.w3.org/1999/xlink" width="3vh" height="3vh" viewBox="0 -28.5 256 256" version="1.1" preserveAspectRatio="xMidYMid">
                  <path xmlns="http://www.w3.org/2000/svg" d="M216.856339,16.5966031 C200.285002,8.84328665 182.566144,3.2084988 164.041564,0 C161.766523,4.11318106 159.108624,9.64549908 157.276099,14.0464379 C137.583995,11.0849896 118.072967,11.0849896 98.7430163,14.0464379 C96.9108417,9.64549908 94.1925838,4.11318106 91.8971895,0 C73.3526068,3.2084988 55.6133949,8.86399117 39.0420583,16.6376612 C5.61752293,67.146514 -3.4433191,116.400813 1.08711069,164.955721 C23.2560196,181.510915 44.7403634,191.567697 65.8621325,198.148576 C71.0772151,190.971126 75.7283628,183.341335 79.7352139,175.300261 C72.104019,172.400575 64.7949724,168.822202 57.8887866,164.667963 C59.7209612,163.310589 61.5131304,161.891452 63.2445898,160.431257 C105.36741,180.133187 151.134928,180.133187 192.754523,160.431257 C194.506336,161.891452 196.298154,163.310589 198.110326,164.667963 C191.183787,168.842556 183.854737,172.420929 176.223542,175.320965 C180.230393,183.341335 184.861538,190.991831 190.096624,198.16893 C211.238746,191.588051 232.743023,181.531619 254.911949,164.955721 C260.227747,108.668201 245.831087,59.8662432 216.856339,16.5966031 Z M85.4738752,135.09489 C72.8290281,135.09489 62.4592217,123.290155 62.4592217,108.914901 C62.4592217,94.5396472 72.607595,82.7145587 85.4738752,82.7145587 C98.3405064,82.7145587 108.709962,94.5189427 108.488529,108.914901 C108.508531,123.290155 98.3405064,135.09489 85.4738752,135.09489 Z M170.525237,135.09489 C157.88039,135.09489 147.510584,123.290155 147.510584,108.914901 C147.510584,94.5396472 157.658606,82.7145587 170.525237,82.7145587 C183.391518,82.7145587 193.761324,94.5189427 193.539891,108.914901 C193.539891,123.290155 183.391518,135.09489 170.525237,135.09489 Z" fill="#5865F2" fillRule="nonzero"></path>
                </svg>
              </h3>
              {settingsState.dc && settingsState.dc.connected ? (
                <div className="discord-connected">
                  <span>Connected to: {settingsState.dc.serverName}</span>
                  <button className="remove-btn" onClick={() => handleDelete("dc")}>x</button>
                </div>) : (
                <p>No Discord Server connected</p>
              )}
              <div className="discord-inputs">
                <input
                  type="text"
                  placeholder="Server IP"
                  value={dcIP}
                  onChange={(e) => setDcIP(e.target.value)}
                  disabled={settingsState.dc?.connected}
                />
                <input
                  type="text"
                  placeholder="Channel ID"
                  value={dcChannel}
                  onChange={(e) => setDcChannel(e.target.value)}
                  disabled={settingsState.dc?.connected}
                />
                <button onClick={() => addDC()} disabled={settingsState.dc?.connected}>
                  Connect
                </button>
              </div>
            </div>
            <div className='bot-settings-delete'>

              <svg
                className="delete-icon"
                onClick={() => handleDelete("bot")}
                xmlns="http://www.w3.org/2000/svg"
                width="3vh"
                height="3vh"
                viewBox="0 0 24 24"
              >
                <title>Click to delete this bot</title>
                <path d="M 10.806641 2 C 10.289641 2 9.7956875 2.2043125 9.4296875 2.5703125 L 9 3 L 4 3 A 1.0001 1.0001 0 1 0 4 5 L 20 5 A 1.0001 1.0001 0 1 0 20 3 L 15 3 L 14.570312 2.5703125 C 14.205312 2.2043125 13.710359 2 13.193359 2 L 10.806641 2 z M 4.3652344 7 L 5.8925781 20.263672 C 6.0245781 21.253672 6.877 22 7.875 22 L 16.123047 22 C 17.121047 22 17.974422 21.254859 18.107422 20.255859 L 19.634766 7 L 4.3652344 7 z" />
              </svg>
              <p>Delete Bot</p>
            </div>
          </div>
        </div>
      )}
      {deleteTarget && settingsState !== null && (
        <div className="modal-backdrop">
          <div className="modal">
            <button className="close-button" onClick={() => setDeleteTarget(null)}>×</button>
            <h3>
              {deleteTarget.type === "bot" && "Do you really want to delete this bot?"}
              {deleteTarget.type === "user" && `Do you really want to remove this user?`}
              {deleteTarget.type === "dc" && "Do you really want to remove the Discord connection?"}
            </h3>
            <p>
              {deleteTarget.type === "bot" && <strong>{settingsState.serverName}</strong>}
              {deleteTarget.type === "user" && <strong>{deleteTarget.user}</strong>}
            </p>
            <button className="confirm-button" onClick={handleConfim}>Confirm</button>
          </div>
        </div>
      )}
    </div>
  );
};

export default BotSettings;