import ToggleSwitch from "./ToggleSwitch";
import UserSettings from "./UserSettings";
import rustLogo from '../assets/rust.jpg';

interface HeaderProps {
    user: string | null;
    isBotSystemOn: boolean;
    handleLogOut: () => void;
}

const Header: React.FC<HeaderProps> = ({ user, isBotSystemOn, handleLogOut }) => {
    const handleToggleSystem = () => {
        // Implement the logic to toggle the bot system on/off
        // PROP WONT BE NEEDED, SINCE BOT SHALL BE ON AT ALL TIMES
    };

    return (
        <div id="dashboard-header">
            <div id='login-header'>
                <img id='dashboard-img' src={rustLogo} alt="" />
                <p className='rustFont'>RUSTBOT</p>
            </div>
            <ToggleSwitch isOn={isBotSystemOn} onToggle={handleToggleSystem} />
            <div className='user-controll'>
                <h2>{user}</h2>
                <UserSettings/>
                <button id='logout' onClick={() => handleLogOut()}>Logout</button>
            </div>
        </div>
    );
};

export default Header;