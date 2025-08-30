import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import rustLogo from '../assets/rust.jpg';

const Login: React.FC = () => {
  const [isRegister, setIsRegister] = useState(false);
  const [loading, setLoading] = useState(false);
  const [userName, setUserName] = useState('');
  const [password, setPassword] = useState('');
  const [verifyPassword, setVerifyPassword] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [error, setError] = useState('');
  const { isAuthenticated, login, register } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (isAuthenticated) {
      navigate('/dashboard', { replace: true });
    }
  }, [isAuthenticated, navigate]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    if (isRegister) {
      if (verifyPassword !== password){
        setError("Passwords dont match")
        setLoading(false);
        return
      }
      const success = await register(userName, password, authCode);
      if (success) {
        const loginSuccess = await login(userName, password)
        setLoading(false);

        if (loginSuccess === "success") navigate('/dashboard', { replace: true });
        else setError("Auto Log in failed. You are registered now!")
      }
      else{
        setLoading(false);
        setError("Invalid registration");
      } 
    }else {
      const success = await login(userName, password);
      setLoading(false);
      if (success === "success") navigate('/dashboard', { replace: true });
      else if (success === "pw") setError('Wrong Password');
      else setError('API failed to Log in');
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
        <button type="submit" disabled={loading}>{isRegister ? "Register" : "Log in"}</button>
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
