import { useState } from 'react';
import './Switch.css';

interface SwitchProps {
  isOn: boolean;
  onToggle: () => void;
  disabled?: boolean;
  debounceTime?: number;
}

/** Small iOS-style on/off toggle. */
const Switch: React.FC<SwitchProps> = ({ isOn, onToggle, disabled = false, debounceTime = 700 }) => {
  const [locked, setLocked] = useState(false);

  const handleClick = () => {
    if (disabled || locked) return;
    onToggle();
    setLocked(true);
    setTimeout(() => setLocked(false), debounceTime);
  };

  return (
    <button
      type="button"
      role="switch"
      aria-checked={isOn}
      disabled={disabled}
      className={`switch ${isOn ? 'on' : 'off'}`}
      onClick={handleClick}
    >
      <span className="switch-knob" />
    </button>
  );
};

export default Switch;
