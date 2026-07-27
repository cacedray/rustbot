import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { meApi, steamRegisterApi, steamLinkApi } from '../services/authService';
import AppFooter from '../components/AppFooter';

// Sign-in is Steam-first: the backend runs Steam OpenID and comes back to
// /login with a URL FRAGMENT — #steam_token=<jwt> for a known account,
// #steam_ticket=<ticket>&steam_name=<persona> for a first visit (then the
// user picks a username + enters an invite code, or links an existing
// password account). The password form stays as a small fallback: the
// service account and any not-yet-linked legacy account still need it.

type Mode = 'signin' | 'steam-finish';

const Login: React.FC = () => {
  const [mode, setMode] = useState<Mode>('signin');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setError] = useState('');

  // Steam finish-setup state (from the callback fragment).
  const [steamTicket, setSteamTicket] = useState('');
  const [steamName, setSteamName] = useState('');
  const [linkExisting, setLinkExisting] = useState(false);

  // Shared form fields (finish-setup AND the password fallback).
  const [userName, setUserName] = useState('');
  const [password, setPassword] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [showPasswordLogin, setShowPasswordLogin] = useState(false);

  const { isAuthenticated, restoring, login, adoptSession } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (isAuthenticated) {
      navigate('/dashboard', { replace: true });
    }
  }, [isAuthenticated, navigate]);

  // Consume the Steam callback fragment exactly once, then strip it from the
  // URL so the token/ticket doesn't linger in the address bar or history.
  useEffect(() => {
    const hash = window.location.hash;
    if (!hash || hash.length < 2) return;
    const params = new URLSearchParams(hash.slice(1));
    const token = params.get('steam_token');
    const ticket = params.get('steam_ticket');
    const steamError = params.get('steam_error');
    if (!token && !ticket && !steamError) return;
    window.history.replaceState(null, '', window.location.pathname);

    if (steamError) {
      setError(
        steamError === 'verify_failed'
          ? 'Steam sign-in could not be verified. Try again.'
          : 'Steam sign-in failed. Try again.',
      );
      return;
    }
    if (token) {
      setLoading(true);
      void meApi(token).then((session) => {
        setLoading(false);
        if (session) {
          adoptSession(session);
          navigate('/dashboard', { replace: true });
        } else {
          setError('Steam sign-in worked but the session could not be loaded. Try again.');
        }
      });
      return;
    }
    if (ticket) {
      setSteamTicket(ticket);
      setSteamName(params.get('steam_name') ?? '');
      setMode('steam-finish');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startSteamLogin = () => {
    window.location.href =
      '/api/auth/steam/login?o=' + encodeURIComponent(window.location.origin);
  };

  // The no-strings exit from Finish setup. This exists because "log in as my
  // old account instead" once routed through the LINK form — which doesn't
  // log you in, it ATTACHES the Steam account you just verified to whatever
  // account you name. Backing out must never touch anything.
  const backToSignIn = () => {
    setMode('signin');
    setLinkExisting(false);
    setSteamTicket('');
    setSteamName('');
    setUserName('');
    setPassword('');
    setAuthCode('');
    setError('');
  };

  const usernameProblem = (): string | null => {
    if (userName.length < 3 || userName.length > 32) {
      return 'Username must be between 3 and 32 characters.';
    }
    if (!/^[A-Za-z0-9_-]+$/.test(userName)) {
      return 'Username may only contain letters, digits, underscores and hyphens.';
    }
    return null;
  };

  const handleSteamFinish = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    const result = linkExisting
      ? await steamLinkApi(steamTicket, userName, password)
      : await (async () => {
          const problem = usernameProblem();
          if (problem) return { ok: false as const, error: problem };
          return steamRegisterApi(steamTicket, userName, authCode);
        })();
    setLoading(false);
    if (result.ok) {
      adoptSession(result.data);
      navigate('/dashboard', { replace: true });
    } else {
      setError(result.error);
    }
  };

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    const loginResult = await login(userName, password);
    setLoading(false);
    if (loginResult.success) {
      navigate('/dashboard', { replace: true });
    } else {
      // 'pw' / 'locked' / 'api' are AuthContext's internal codes — a wrong
      // password used to literally display the string "pw", and an unreachable
      // server showed "wrong password", sending people off to reset
      // credentials that were fine.
      setError(
        loginResult.error === 'pw'
          ? 'Wrong username or password.'
          : loginResult.error === 'locked'
            ? 'Too many attempts — this account is locked for a few minutes.'
            : loginResult.error === 'api'
              ? 'Could not reach the server — try again in a moment.'
              : loginResult.error || 'Sign-in failed.',
      );
    }
  };

  // Don't flash the form at someone who is already signed in and just hit F5.
  if (restoring) return null;

  return (
    <div className='content login-page'>
      <div className='login-column'>
        <div id='login-header'>
          <div className='brand-mark lg'>R</div>
          <div>
            <div className='brand-word lg'>RUSTBOT</div>
            <div className='login-sub'>rust+ bot hosting</div>
          </div>
        </div>

        {mode === 'signin' && (
          <section className='panel login-card'>
            <div className='panel-head'>
              <span className='panel-title'>Sign in</span>
              <span className='panel-meta'>invite only</span>
            </div>

            <div className='login-body'>
              <button
                className='btn accent block'
                type='button'
                onClick={startSteamLogin}
                disabled={loading}
              >
                Sign in through Steam
              </button>
              <p className='login-hint'>
                First time here? Sign in through Steam — you can pick a username
                and enter your invite code right after.
              </p>

              {showPasswordLogin && (
                <form onSubmit={handlePasswordLogin}>
                  <input
                    className='field'
                    type='text'
                    value={userName}
                    onChange={e => setUserName(e.target.value)}
                    placeholder='Username'
                    required
                  />
                  <input
                    className='field'
                    type='password'
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder='Password'
                    required
                  />
                  <button className='btn block' type='submit' disabled={loading}>
                    Log in with password
                  </button>
                </form>
              )}
              {errorMessage && <p className='login-error'>{errorMessage}</p>}
            </div>
          </section>
        )}

        {mode === 'steam-finish' && (
          <section className='panel login-card'>
            <div className='panel-head'>
              <span className='panel-title'>
                {linkExisting ? 'Link your account' : 'Finish setup'}
              </span>
              <span className='panel-meta'>invite only</span>
            </div>
            <div className='login-body'>
              <p className='login-hint'>
                Signed in through Steam{steamName ? ` as ${steamName}` : ''}.{' '}
                {linkExisting
                  ? 'This PERMANENTLY attaches your Steam to the account below - from then on that account signs in through Steam. Only do this for your own existing account.'
                  : 'Pick a username and enter your invite code to create your account.'}
              </p>
              <form onSubmit={handleSteamFinish}>
                <input
                  className='field'
                  type='text'
                  value={userName}
                  onChange={e => setUserName(e.target.value)}
                  placeholder='Username'
                  required
                />
                {linkExisting ? (
                  <input
                    className='field'
                    type='password'
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder='Password'
                    required
                  />
                ) : (
                  <input
                    className='field'
                    type='password'
                    value={authCode}
                    onChange={e => setAuthCode(e.target.value)}
                    placeholder='Auth Code'
                    required
                  />
                )}
                <button className='btn accent block' type='submit' disabled={loading}>
                  {linkExisting ? 'Attach Steam to this account' : 'Create account'}
                </button>
                {errorMessage && <p className='login-error'>{errorMessage}</p>}
              </form>
            </div>
          </section>
        )}

        {mode === 'signin' ? (
          <p className='login-register-switch'>
            Service or legacy account?
            <button
              type='button'
              onClick={() => {
                setShowPasswordLogin(!showPasswordLogin);
                setError('');
              }}
            >
              {showPasswordLogin ? 'Hide password login' : 'Log in with password'}
            </button>
          </p>
        ) : (
          <div className='login-switch-stack'>
            <p className='login-register-switch'>
              {linkExisting
                ? 'No existing account to attach?'
                : 'Already have an account here and want it on Steam?'}
              <button
                type='button'
                onClick={() => {
                  setLinkExisting(!linkExisting);
                  setError('');
                }}
              >
                {linkExisting ? 'Create a new account' : 'Attach it to this Steam'}
              </button>
            </p>
            <p className='login-register-switch'>
              Just want to sign in normally?
              <button type='button' onClick={backToSignIn}>
                Back to sign in
              </button>
            </p>
          </div>
        )}
      </div>
      <AppFooter />
    </div>
  );
};

export default Login;
