import { Router } from 'express';
import bcrypt from 'bcrypt';
import QRCode from 'qrcode';
import pool from '../db/connection.js';
import { signToken, signMfaTicket, verifyMfaTicket } from '../middleware/auth.js';
import {
  generateSecret,
  verifyTotp,
  otpauthUrl,
  encryptSecret,
  decryptSecret,
  ISSUER,
} from '../services/totp.js';

const router = Router();

const LOGIN_ERROR = 'Login error';
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
const failures = new Map();
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

function isLocked(key) {
  const entry = failures.get(key);
  if (!entry) return false;
  if (Date.now() - entry.first > LOCK_MS) {
    failures.delete(key);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(key) {
  const entry = failures.get(key);
  if (!entry || Date.now() - entry.first > LOCK_MS) failures.set(key, { count: 1, first: Date.now() });
  else entry.count++;
}

function fail(res, status = 401) {
  return res.status(status).json({ error: LOGIN_ERROR });
}

function issueSession(res, user) {
  const publicUser = { id: user.id, username: user.username };
  res.json({ success: true, user: publicUser, token: signToken(publicUser) });
}

router.post('/l', async (req, res) => {
  try {
    const username = String(req.body?.u ?? '').trim();
    const password = String(req.body?.p ?? '');
    if (!username || !password) return fail(res, 400);

    const limitKey = `pw:${username.toLowerCase()}`;
    if (isLocked(limitKey)) return fail(res, 429);

    const [rows] = await pool.execute(
      'SELECT id, username, password_hash, require_2fa, totp_secret, totp_enabled FROM users WHERE username = ?',
      [username]
    );
    const user = rows[0];
    const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
    if (!user && ok) return fail(res);
    if (!ok) {
      recordFailure(limitKey);
      return fail(res);
    }
    failures.delete(limitKey);

    if (!user.require_2fa) return issueSession(res, user);

    if (user.totp_enabled && user.totp_secret) {
      return res.json({ mfa: 'verify', ticket: signMfaTicket(user, 'verify') });
    }

    let secret;
    try {
      secret = user.totp_secret ? decryptSecret(user.totp_secret) : null;
    } catch {
      secret = null;
    }
    if (!secret) {
      secret = generateSecret();
      await pool.execute('UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = NULL WHERE id = ?', [
        encryptSecret(secret),
        user.id,
      ]);
    }
    const url = otpauthUrl(secret, user.username);
    res.json({
      mfa: 'setup',
      ticket: signMfaTicket(user, 'setup'),
      qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }),
      secret,
      issuer: ISSUER,
      account: user.username,
    });
  } catch (err) {
    console.error(err);
    fail(res, 500);
  }
});

router.post('/l/otp', async (req, res) => {
  try {
    const ticket = verifyMfaTicket(req.body?.t);
    if (!ticket) return fail(res);

    const limitKey = `otp:${ticket.sub}`;
    if (isLocked(limitKey)) return fail(res, 429);

    const [rows] = await pool.execute(
      'SELECT id, username, require_2fa, totp_secret, totp_enabled, totp_last_step FROM users WHERE id = ?',
      [ticket.sub]
    );
    const user = rows[0];
    if (!user || !user.require_2fa || !user.totp_secret) return fail(res);
    if (ticket.mode === 'verify' && !user.totp_enabled) return fail(res);

    let secret;
    try {
      secret = decryptSecret(user.totp_secret);
    } catch (err) {
      console.error('2FA: cannot decrypt TOTP secret (check TOTP_ENCRYPTION_KEY)', err.message);
      return fail(res, 500);
    }

    const lastStep = user.totp_last_step === null ? null : Number(user.totp_last_step);
    const step = verifyTotp(secret, req.body?.c, { lastStep });
    if (step === null) {
      recordFailure(limitKey);
      return fail(res);
    }
    failures.delete(limitKey);

    const [result] = await pool.execute(
      `UPDATE users SET totp_last_step = ?, totp_enabled = 1
        WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)`,
      [step, user.id, step]
    );
    if (result.affectedRows === 0) return fail(res);

    issueSession(res, user);
  } catch (err) {
    console.error(err);
    fail(res, 500);
  }
});

export default router;
