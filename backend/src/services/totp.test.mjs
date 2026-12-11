import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  base32Encode,
  base32Decode,
  hotp,
  totp,
  verifyTotp,
  generateSecret,
  otpauthUrl,
  encryptSecret,
  decryptSecret,
  currentStep,
} from './totp.js';

const rfcSecret = base32Encode(Buffer.from('12345678901234567890'));
assert.equal(rfcSecret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
assert.deepEqual(base32Decode(rfcSecret), Buffer.from('12345678901234567890'));

const rfc6238 = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
];
for (const [t, expected] of rfc6238) {
  assert.equal(hotp(rfcSecret, Math.floor(t / 30), 8), expected, `RFC 6238 vector at t=${t}`);
  assert.equal(totp(rfcSecret, t * 1000), expected.slice(-6), `6-digit code at t=${t}`);
}

const rfc4226 = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
rfc4226.forEach((code, i) => assert.equal(hotp(rfcSecret, i), code, `RFC 4226 counter ${i}`));

const secret = generateSecret();
assert.match(secret, /^[A-Z2-7]{32}$/);

const now = 1_800_000_000_000;
const step = currentStep(now);
assert.equal(verifyTotp(secret, totp(secret, now), { now }), step, 'current code accepted');
assert.equal(verifyTotp(secret, totp(secret, now - 30_000), { now }), step - 1, 'previous 30s code accepted (clock drift)');
assert.equal(verifyTotp(secret, totp(secret, now + 30_000), { now }), step + 1, 'next 30s code accepted (clock drift)');
assert.equal(verifyTotp(secret, totp(secret, now - 90_000), { now }), null, 'code from 90s ago rejected');
assert.equal(verifyTotp(secret, totp(secret, now), { now, lastStep: step }), null, 'same code cannot be used twice');
assert.equal(verifyTotp(secret, ` ${totp(secret, now).slice(0, 3)} ${totp(secret, now).slice(3)} `, { now }), step, 'spaces ignored');
assert.equal(verifyTotp(secret, '12345', { now }), null);
assert.equal(verifyTotp(secret, 'abcdef', { now }), null);
assert.equal(verifyTotp(secret, '', { now }), null);

const url = otpauthUrl(secret, 'alice@example.com');
assert.ok(url.startsWith('otpauth://totp/WYR%20Virtual%20Listing%3Aalice%40example.com?'));
assert.ok(url.includes(`secret=${secret}`) && url.includes('period=30') && url.includes('digits=6'));

process.env.TOTP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
const stored = encryptSecret(secret);
assert.ok(stored.startsWith('v1:') && !stored.includes(secret));
assert.equal(decryptSecret(stored), secret);
assert.notEqual(encryptSecret(secret), stored, 'random IV per encryption');
process.env.TOTP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
assert.throws(() => decryptSecret(stored), 'wrong key cannot decrypt');

console.log('totp: all tests passed');
