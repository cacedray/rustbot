import React, { useState } from 'react';
import { validateBotForm } from "../utils/validationUtils";
import { BotFormData, TOKEN, validationResult } from '../types';
import { useAuth } from '../context/AuthContext';

type BotFormProps = {
  submit: (data: BotFormData, token: TOKEN) => Promise<void> | void;
};

const BotForm: React.FC<BotFormProps> = ({ submit }) => {
  const { token } = useAuth();

  const [form, setForm] = useState({
    ip: '',
    port: '',
    steam: '',
    token: '',
  });

  const [errorMsg, setErrorMsg] = useState('');

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [e.target.name]: e.target.value })
  };

  const validateForm = () => {
    const { invalidFields }: validationResult = validateBotForm(form);
    if (invalidFields.length > 0) {
      setErrorMsg(`Invalid Input (${invalidFields.join(', ')})`);
      return false;
    }
    setErrorMsg('');
    return true;
  };

  const handleSubmit = () => {
    if (!validateForm()) return;

    submit(form, token);

    setForm({
      ip: '',
      port: '',
      steam: '',
      token: '',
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
