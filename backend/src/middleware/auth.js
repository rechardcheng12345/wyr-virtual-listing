import jwt from 'jsonwebtoken';

const TOKEN_TTL = '12h';
const MFA_TICKET_TTL = '5m';

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}

export function signToken(user) {
  return jwt.sign({ sub: user.id, username: user.username, typ: 'access' }, secret(), { expiresIn: TOKEN_TTL });
}

export function signMfaTicket(user, mode) {
  return jwt.sign({ sub: user.id, typ: 'mfa', mode }, secret(), { expiresIn: MFA_TICKET_TTL });
}

export function verifyMfaTicket(ticket) {
  try {
    const payload = jwt.verify(String(ticket ?? ''), secret());
    return payload.typ === 'mfa' ? payload : null;
  } catch {
    return null;
  }
}

export function requireAuth(req, res, next) {
  const header = req.get('authorization') ?? '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ error: 'Not logged in' });
  }
  try {
    const payload = jwt.verify(token, secret());
    if (payload.typ !== 'access') throw new Error('not an access token');
    req.user = { id: payload.sub, username: payload.username };
    next();
  } catch {
    res.status(401).json({ error: 'Session expired, please log in again' });
  }
}
