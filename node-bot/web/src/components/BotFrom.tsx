import React, { useState } from 'react';

interface BotFormProps {
  onAdd: (bot: any) => void;
}

const BotForm: React.FC<BotFormProps> = ({ onAdd }) => {
  const [form, setForm] = useState({
    BotName: '',
    ServerIp: '',
    ServerPort: '',
    SteamId: '',
    SteamToken: '',
  });

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [e.target.name]: e.target.value });
  };

  const handleSubmit = () => {
    onAdd({ ...form, status: false });
    setForm({ BotName: '', ServerIp: '', ServerPort: '', SteamId: '', SteamToken: '' });
  };

  return (
    <div className="form-container">
      {Object.entries(form).map(([key, value]) => (
        <input
          key={key}
          name={key}
          value={value}
          onChange={handleChange}
          placeholder={key}
          className=""
        />
      ))}
      <button onClick={handleSubmit}>ADD</button>
    </div>
  );
};

export default BotForm;
