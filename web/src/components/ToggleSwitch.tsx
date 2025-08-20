import React, {useState} from 'react';
import './ToggleSwitch.css';

interface ToggleSwitchProps {
  isOn: boolean;
  onToggle: () => void;
  debounceTime?: number;
}

const ToggleSwitch: React.FC<ToggleSwitchProps> = ({ isOn, onToggle, debounceTime = 700 }) => {

  const [isLocked, setIsLocked] = useState(false);
  const handleClick = () => {
    if (isLocked) return;
    console.log("qdqwdwqdwqdqwdwqdwqdwqdqwd")
    onToggle();
    setIsLocked(true);
    setTimeout(() => setIsLocked(false), debounceTime);
  };

  
  return (
    <div
      className={`toggle-switch ${isOn ? 'on' : 'off'}`}
      onClick={handleClick}
    >
      <div className="toggle-circle" />
      <span className="toggle-label">{isOn ? 'ON' : 'OFF'}</span>
    </div>
  );
};

export default ToggleSwitch;
