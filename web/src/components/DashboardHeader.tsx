import UserSettings from "./UserSettings";
import rustLogo from '../assets/rust.jpg';

interface HeaderProps {
    user: string | null;
    isBotSystemOn: boolean;
    handleLogOut: () => void;
}

const Header: React.FC<HeaderProps> = ({ user, isBotSystemOn, handleLogOut }) => {
    return (
        <div id="dashboard-header">
            <div id='login-header'>
                <img id='dashboard-img' src={rustLogo} alt="" />
                <p className='rustFont'>RUSTBOT</p>
            </div>
            <div className={`bot-status ${isBotSystemOn ? 'online' : 'offline'}`} title={isBotSystemOn ? 'Bot runtime is connected' : 'Bot runtime is offline'}>
                <span className="bot-status-dot" />
                {isBotSystemOn ? 'Bot Online' : 'Bot Offline'}
            </div>
            <div className='user-controll'>
                <h2>{user}</h2>
                <UserSettings/>
                <button id='logout' onClick={() => handleLogOut()}>Logout</button>
            </div>
        </div>
    );
};

export default Header;