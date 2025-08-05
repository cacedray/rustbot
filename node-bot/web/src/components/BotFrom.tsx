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

  const [errorMsg, setErrorMsg] = useState('');  

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [e.target.name]: e.target.value })
  };

  const validateForm = () => {
    const { BotName, ServerIp, ServerPort, SteamId, SteamToken } = form;

    const invalidFields: string[] = [];

    const isValidIp = (ip: string) =>
      /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) &&
      ip.split('.').every(o => +o >= 0 && +o <= 255);

    const isValidPort = (port: string) =>
      /^\d+$/.test(port) && +port > 0 && +port <= 65535;

    const isValidSteamId = (id: string) =>
      /^7656\d{13}$/.test(id);

    const isValidToken = (token: string) =>
      /^\d{6,11}$/.test(token);

    if (BotName.trim().length < 2) invalidFields.push('BotName');
    if (!isValidIp(ServerIp)) invalidFields.push('IP');
    if (!isValidPort(ServerPort)) invalidFields.push('Port');
    if (!isValidSteamId(SteamId)) invalidFields.push('SteamID');
    if (!isValidToken(SteamToken)) invalidFields.push('Token');

    if (invalidFields.length > 0) {
      setErrorMsg(`Invalid Input (${invalidFields.join(', ')})`);
      return false;
    }

    setErrorMsg('');
    return true;
  };

  const handleSubmit = () => {
    if (!validateForm()) return;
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
    setErrorMsg('');
  };

  return (
    <div className='form-wrapper'>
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
      {errorMsg && (
        <div className='error-msg-form'>
          {errorMsg}
        </div>
      )}
    </div>
    
  );
};

export default BotForm;
