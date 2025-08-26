import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import rustLogo from '../assets/rust.jpg';

const Login: React.FC = () => {
  const [isRegister, setIsRegister] = useState(false);
  const [userName, setUserName] = useState('');
  const [password, setPassword] = useState('');
  const [verifyPassword, setVerifyPassword] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [error, setError] = useState('');
  const { login } = useAuth();
  const { register } = useAuth();
  const navigate = useNavigate();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isRegister) {
      if (verifyPassword !== password){
        setError("Passwords dont match")
        return
      }
      if (register(userName, password, authCode)){
        navigate('/dashboard')
      }else {
        setError("Invalid registration")
      }

    }else {
      if (login(userName, password)) {
        navigate('/dashboard');
      } else {
        setError('Wrong Password');
      }
    }
  };

  return (
    <div className='content'>
      <div id='login-header' className='login-spacing'>
        <img id='login-img' src={rustLogo} alt="" />
        <p className='rustFont'>RUSTBOT</p>
      </div>

      <form onSubmit={handleSubmit}>
        <input
          className='login-text'
          type="text"
          value={userName}
          onChange={e => setUserName(e.target.value)}
          placeholder="Username"
          required
        />
        <input
          type="password"
          value={password}
          onChange={e => setPassword(e.target.value)}
          placeholder="Password"
          required
        />

        {isRegister && (
          <>
            <input
              type="password"
              value={verifyPassword}
              onChange={e => setVerifyPassword(e.target.value)}
              placeholder="Verify Password"
              required
            />
            <input
              type="password"
              value={authCode}
              onChange={e => setAuthCode(e.target.value)}
              placeholder="Auth Code"
              required
            />
          </>
        )}
        <button type="submit">{isRegister ? "Register" : "Log in"}</button>
        {error && <p style={{ color: 'red' }}>{error}</p>}
      </form>
      <p className='login-register-switch'>
        {isRegister ? "Already got an Acc?" : "Dont have an Acc?"}
        <button
          type="button"
          onClick={() => {
            setIsRegister(!isRegister);
            setError('');
          }}
        >
          {isRegister ? "Log in" : "Register now"}
        </button>
      </p>
    </div>
  );
};

export default Login;
