import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

const Login: React.FC = () => {
  const [isRegister, setIsRegister] = useState(false);
  const [loading, setLoading] = useState(false);

  const [userName, setUserName] = useState('');
  const [password, setPassword] = useState('');
  const [verifyPassword, setVerifyPassword] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [errorMessage, setError] = useState('');

  const { isAuthenticated, restoring, login, register } = useAuth();
  const navigate = useNavigate();

  const doLogin = async () => {
    const loginResult = await login(userName, password);
    if (loginResult.success) {
      navigate('/dashboard', { replace: true });
    } else {
      setError(loginResult.error);
    }
  }

  useEffect(() => {
    if (isAuthenticated) {
      navigate('/dashboard', { replace: true });
    }
  }, [isAuthenticated, navigate]);

  // Mirrors the constraints on the backend's RegisterRequest. Kept in sync by
  // hand — the backend is the one that enforces them; this only saves a round
  // trip and tells the user the rule before they pick a password.
  const registerProblem = (): string | null => {
    if (userName.length < 3 || userName.length > 32) {
      return "Username must be between 3 and 32 characters.";
    }
    if (!/^[A-Za-z0-9_-]+$/.test(userName)) {
      return "Username may only contain letters, digits, underscores and hyphens.";
    }
    if (password.length < 12) {
      return "Password must be at least 12 characters.";
    }
    if (password.length > 72) {
      return "Password must be 72 characters or fewer.";
    }
    if (verifyPassword !== password) {
      return "Passwords dont match";
    }
    return null;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    if (isRegister) {
      const problem = registerProblem();
      if (problem) {
        setError(problem);
        setLoading(false);
        return
      }

      const result = await register(userName, password, authCode);
      if (result.success) {
        await doLogin();
      } else {
        setError(result.error);
      }
      setLoading(false);
    } else {
      await doLogin();
      setLoading(false);
    }
  };

  // Don't flash the form at someone who is already signed in and just hit F5.
  if (restoring) return null;

  return (
    <div className='content login-page'>
      <div id='login-header'>
        <div className='brand-mark lg'>R</div>
        <div>
          <div className='brand-word lg'>RUSTBOT</div>
          <div className='login-sub'>rust+ bot hosting</div>
        </div>
      </div>

      <section className='panel login-card'>
        <div className='panel-head'>
          <span className='panel-title'>{isRegister ? 'Create account' : 'Sign in'}</span>
          {isRegister && <span className='panel-meta'>invite only</span>}
        </div>
        <form onSubmit={handleSubmit}>
          <input
            className="field"
            type="text"
            value={userName}
            onChange={e => setUserName(e.target.value)}
            placeholder="Username"
            required
          />
          <input
            className="field"
            type="password"
            value={password}
            onChange={e => setPassword(e.target.value)}
            placeholder="Password"
            required
          />

          {isRegister && (
            <>
              <input
                className="field"
                type="password"
                value={verifyPassword}
                onChange={e => setVerifyPassword(e.target.value)}
                placeholder="Verify Password"
                required
              />
              <input
                className="field"
                type="password"
                value={authCode}
                onChange={e => setAuthCode(e.target.value)}
                placeholder="Auth Code"
                required
              />
              <p className='login-hint'>
                At least 12 characters. Username: 3–32 letters, digits, underscores or hyphens.
              </p>
            </>
          )}
          <button className='btn accent block' type="submit" disabled={loading}>
            {isRegister ? "Register" : "Log in"}
          </button>
          {errorMessage && <p className='login-error'>{errorMessage}</p>}
        </form>
      </section>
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
