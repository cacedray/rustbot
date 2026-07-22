import { useState } from 'react';

interface SwitchProps {
  isOn: boolean;
  onToggle: () => void;
  disabled?: boolean;
  debounceTime?: number;
}

/** The app's on/off toggle (styled in App.css under "Toggle"), with a short
 *  debounce so a double-click can't fire two commands at a bot. */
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
