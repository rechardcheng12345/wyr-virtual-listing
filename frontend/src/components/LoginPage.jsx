import { useState } from 'react';
import axios from 'axios';

const LOGIN_ERROR = 'Login error';

export default function LoginPage({ onLoggedIn }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [mfa, setMfa] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const handlePassword = async (e) => {
    e.preventDefault();
    if (!username.trim() || !password) {
      setError(LOGIN_ERROR);
      return;
    }
    setError('');
    setLoading(true);
    try {
      const { data } = await axios.post('/api/l', { u: username.trim(), p: password });
      if (data.mfa) {
        setMfa(data);
        setCopied(false);
        setCode('');
        setPassword('');
      } else {
        onLoggedIn(data);
      }
    } catch {
      setError(LOGIN_ERROR);
    } finally {
      setLoading(false);
    }
  };

  const handleCode = async (e) => {
    e.preventDefault();
    const clean = code.replace(/\s/g, '');
    if (!/^\d{6}$/.test(clean)) {
      setError(LOGIN_ERROR);
      return;
    }
    setError('');
    setLoading(true);
    try {
      const { data } = await axios.post('/api/l/otp', { t: mfa.ticket, c: clean });
      onLoggedIn(data);
    } catch {
      setError(LOGIN_ERROR);
      setCode('');
    } finally {
      setLoading(false);
    }
  };

  const backToPassword = () => {
    setMfa(null);
    setCode('');
    setError('');
  };

  const subtitle = !mfa
    ? 'Sign in to continue'
    : mfa.mfa === 'setup'
    ? 'Set up two-factor authentication'
    : 'Enter the 6-digit code from your authenticator app';

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        background: '#f5f6fa',
      }}
    >
      <form
        onSubmit={mfa ? handleCode : handlePassword}
        style={{
          width: '100%',
          maxWidth: 380,
          background: '#fff',
          borderRadius: 16,
          padding: 32,
          boxShadow: '0 4px 20px rgba(0,0,0,0.06)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, marginBottom: 20 }}>
          <img src="/logo.jpeg" alt="WYR" style={{ width: 40, height: 40, objectFit: 'contain', borderRadius: 8 }} />
          <h1 style={{ fontSize: '1.35rem', fontWeight: 700, color: '#1a202c' }}>WYR Virtual Listing</h1>
        </div>

        <p style={{ textAlign: 'center', color: '#64748b', fontSize: '0.9rem', marginBottom: 24 }}>{subtitle}</p>

        {error && (
          <div
            style={{
              color: '#ef4444',
              fontSize: '0.85rem',
              background: '#fef2f2',
              padding: '8px 12px',
              borderRadius: 8,
              marginBottom: 16,
            }}
          >
            {error}
          </div>
        )}

        {!mfa ? (
          <>
            <div className="form-group" style={{ marginBottom: 14 }}>
              <label>Username</label>
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus />
            </div>

            <div className="form-group" style={{ marginBottom: 20 }}>
              <label>Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
            </div>
          </>
        ) : (
          <>
            {mfa.mfa === 'setup' && (
              <div style={{ fontSize: '0.85rem', color: '#334155', marginBottom: 16, lineHeight: 1.5 }}>
                <ol style={{ paddingLeft: 18, marginBottom: 12 }}>
                  <li>Install an authenticator app (Google Authenticator, Microsoft Authenticator or Authy).</li>
                  <li>In the app, add an account and scan this QR code.</li>
                  <li>Enter the 6-digit code the app shows.</li>
                </ol>
                <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 10 }}>
                  <img src={mfa.qr} alt="Authenticator QR code" style={{ width: 200, height: 200 }} />
                </div>
                <div style={{ fontSize: '0.75rem', color: '#64748b' }}>
                  <div style={{ textAlign: 'center', marginBottom: 6 }}>
                    Can't scan? In the app choose <strong>Enter a setup key</strong>, type <strong>Time based</strong>, and use:
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      readOnly
                      value={mfa.secret}
                      onFocus={(e) => e.target.select()}
                      style={{ flex: 1, fontFamily: 'monospace', fontSize: '0.8rem', padding: '6px 8px' }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: '6px 10px', fontSize: '0.75rem' }}
                      onClick={() => navigator.clipboard?.writeText(mfa.secret).then(() => setCopied(true))}
                    >
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div style={{ marginTop: 6 }}>
                    Only letters A–Z and digits 2–7 (never 0, 1, 8 or 9). No spaces.
                  </div>
                </div>
              </div>
            )}

            <div className="form-group" style={{ marginBottom: 20 }}>
              <label>Authentication code</label>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^\d\s]/g, '').slice(0, 7))}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                autoFocus
                style={{ letterSpacing: '0.3em', fontSize: '1.1rem', textAlign: 'center' }}
              />
            </div>
          </>
        )}

        <button
          type="submit"
          className="btn btn-primary"
          disabled={loading}
          style={{ width: '100%', justifyContent: 'center' }}
        >
          {loading ? 'Signing in…' : mfa ? 'Verify' : 'Sign In'}
        </button>

        {mfa && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={backToPassword}
            disabled={loading}
            style={{ width: '100%', justifyContent: 'center', marginTop: 10 }}
          >
            Back
          </button>
        )}
      </form>
    </div>
  );
}
