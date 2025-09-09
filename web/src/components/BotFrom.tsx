import React, { useState } from 'react';
import { sendCommand } from "../services/botservices";

const BotForm: React.FC = ({ }) => {
  const [form, setForm] = useState({
    BotName: '',
    ServerIp: '',
    ServerPort: '',
    SteamId: '',
    Token: '',
  });

  const [errorMsg, setErrorMsg] = useState('');  

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [e.target.name]: e.target.value })
  };

  const validateForm = () => {
    const { BotName, ServerIp, ServerPort, SteamId, Token } = form;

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
    //if (!isValidToken(Token)) invalidFields.push('Token');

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
      ip: form.ServerIp,
      port: form.ServerPort,
      steam: form.SteamId,
      token: form.Token
    };

    sendCommand('bots/new', payload);

    setForm({
      BotName: '',
      ServerIp: '',
      ServerPort: '',
      SteamId: '',
      Token: '',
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
