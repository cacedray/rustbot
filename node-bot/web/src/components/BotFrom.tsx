import React, { useState } from 'react';

interface BotFormProps {
  sendCommand: (endpoint: string, payload: any) => void;
}

const BotForm: React.FC<BotFormProps> = ({ sendCommand }) => {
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
    const payload = {
      name: form.BotName,
      bot: {
        ip: form.ServerIp,
        port: form.ServerPort,
        steamId: form.SteamId,
        token: form.SteamToken,
        running: false,
      },
    };

    sendCommand('new', payload);

    setForm({
      BotName: '',
      ServerIp: '',
      ServerPort: '',
      SteamId: '',
      SteamToken: '',
    });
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
