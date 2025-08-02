import React, { useState } from 'react';

interface BotFormProps {
  onAdd: (bot: any) => void;
}

const BotForm: React.FC<BotFormProps> = ({ onAdd }) => {
  const [form, setForm] = useState({
    name: '',
    ip: '',
    port: '',
    steamId: '',
    token: '',
  });

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [e.target.name]: e.target.value });
  };

  const handleSubmit = () => {
    onAdd({ ...form, status: false });
    setForm({ name: '', ip: '', port: '', steamId: '', token: '' });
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
