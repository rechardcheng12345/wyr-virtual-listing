import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mock } from 'node:test';
import bcrypt from 'bcrypt';

process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.TOTP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');

const users = [
  { id: 1, username: 'admin', password_hash: bcrypt.hashSync('admin-pass', 4), require_2fa: 0, totp_secret: null, totp_enabled: 0, totp_last_step: null },
  { id: 2, username: 'alice', password_hash: bcrypt.hashSync('alice-pass', 4), require_2fa: 1, totp_secret: null, totp_enabled: 0, totp_last_step: null },
];

const pool = {
  async execute(sql, params) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('SELECT') && q.includes('WHERE username = ?')) return [users.filter((u) => u.username === params[0]).map((u) => ({ ...u }))];
    if (q.startsWith('SELECT') && q.includes('WHERE id = ?')) return [users.filter((u) => u.id === params[0]).map((u) => ({ ...u }))];
    if (q.startsWith('UPDATE users SET totp_secret = ?')) {
      const u = users.find((x) => x.id === params[1]);
      Object.assign(u, { totp_secret: params[0], totp_enabled: 0, totp_last_step: null });
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE users SET totp_last_step = ?')) {
      const [step, id] = params;
      const u = users.find((x) => x.id === id);
      if (u.totp_last_step !== null && !(u.totp_last_step < step)) return [{ affectedRows: 0 }];
      Object.assign(u, { totp_last_step: step, totp_enabled: 1 });
      return [{ affectedRows: 1 }];
    }
    throw new Error(`unexpected SQL: ${q}`);
  },
};

mock.module(new URL('../db/connection.js', import.meta.url).href, { defaultExport: pool });

const { default: express } = await import('express');
const { default: authRouter } = await import('./auth.js');
const { requireAuth } = await import('../middleware/auth.js');
const { totp, hotp, currentStep } = await import('../services/totp.js');

const app = express();
app.use(express.json());
app.use('/api', authRouter);
app.use('/api', requireAuth);
app.get('/api/ping', (req, res) => res.json({ user: req.user.username }));
const server = app.listen(0);
const base = `http://localhost:${server.address().port}/api`;

const post = async (path, body) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const ping = async (token) => (await fetch(`${base}/ping`, { headers: { Authorization: `Bearer ${token}` } })).status;

try {
  let r = await post('/l', { u: 'admin', p: 'admin-pass' });
  assert.equal(r.status, 200);
  assert.ok(r.body.token && !r.body.mfa, 'admin (require_2fa = 0) logs in with password only');
  assert.equal(await ping(r.body.token), 200);

  r = await post('/l', { u: 'admin', p: 'wrong' });
  assert.deepEqual([r.status, r.body], [401, { error: 'Login error' }]);
  r = await post('/l', { u: 'nobody', p: 'x' });
  assert.deepEqual([r.status, r.body], [401, { error: 'Login error' }], 'unknown user gives the same error');
  r = await post('/l', { u: '', p: '' });
  assert.deepEqual(r.body, { error: 'Login error' });

  r = await post('/l', { u: 'alice', p: 'alice-pass' });
  assert.equal(r.status, 200);
  assert.equal(r.body.mfa, 'setup', 'first login of a 2FA user starts setup');
  assert.ok(!r.body.token, 'no session token before the OTP');
  assert.match(r.body.qr, /^data:image\/png;base64,/);
  const secret = r.body.secret;
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.ok(users[1].totp_secret.startsWith('v1:') && !users[1].totp_secret.includes(secret), 'secret stored encrypted');
  const setupTicket = r.body.ticket;

  assert.equal(await ping(setupTicket), 401, 'the MFA ticket is not a login session');

  r = await post('/l', { u: 'alice', p: 'alice-pass' });
  assert.equal(r.body.secret, secret, 'QR stays the same until setup is finished');

  r = await post('/l/otp', { t: setupTicket, c: '000000' === totp(secret) ? '111111' : '000000' });
  assert.deepEqual([r.status, r.body], [401, { error: 'Login error' }]);

  r = await post('/l/otp', { t: setupTicket, c: totp(secret) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.username, 'alice');
  assert.equal(await ping(r.body.token), 200);
  assert.equal(users[1].totp_enabled, 1, 'setup confirmed');

  r = await post('/l', { u: 'alice', p: 'alice-pass' });
  assert.equal(r.body.mfa, 'verify', 'later logins ask for the code only');
  assert.ok(!r.body.qr && !r.body.secret, 'secret is never shown again');
  const ticket = r.body.ticket;

  r = await post('/l/otp', { t: ticket, c: totp(secret) });
  assert.equal(r.status, 401, 'the same code cannot be used twice');

  r = await post('/l/otp', { t: ticket, c: hotp(secret, currentStep() + 1) });
  assert.equal(r.status, 200, 'next 30-second code works (clock drift)');

  r = await post('/l/otp', { t: 'garbage', c: '123456' });
  assert.deepEqual([r.status, r.body], [401, { error: 'Login error' }]);
  r = await post('/l/otp', { t: r.body.token, c: '123456' });
  assert.equal(r.status, 401);

  r = await post('/l', { u: 'alice', p: 'alice-pass' });
  const t2 = r.body.ticket;
  for (let i = 0; i < 5; i++) await post('/l/otp', { t: t2, c: '999999' === hotp(secret, currentStep() + 2) ? '888888' : '999999' });
  r = await post('/l/otp', { t: t2, c: hotp(secret, currentStep() + 2) });
  assert.deepEqual([r.status, r.body], [429, { error: 'Login error' }], 'locked after 5 wrong codes, even with the right one');

  for (let i = 0; i < 5; i++) await post('/l', { u: 'admin', p: 'nope' });
  r = await post('/l', { u: 'admin', p: 'admin-pass' });
  assert.deepEqual([r.status, r.body], [429, { error: 'Login error' }], 'locked after 5 wrong passwords');

  console.log('auth 2FA: all tests passed');
} finally {
  server.close();
}
