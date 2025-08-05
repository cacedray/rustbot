import React from 'react';
import './ToggleSwitch.css';

interface ToggleSwitchProps {
  isOn: boolean;
  onToggle: () => void;
}

const ToggleSwitch: React.FC<ToggleSwitchProps> = ({ isOn, onToggle }) => {
  return (
    <div
      className={`toggle-switch ${isOn ? 'on' : 'off'}`}
      onClick={onToggle}
    >
      <div className="toggle-circle" />
      <span className="toggle-label">{isOn ? 'ON' : 'OFF'}</span>
    </div>
  );
};

export default ToggleSwitch;
