import { totp, PERIOD } from '../src/services/totp.js';

const secret = process.argv[2];
if (!secret) {
  console.error('Usage: node backend/scripts/totp-now.js <setup key shown under the QR code>');
  process.exit(1);
}
const left = PERIOD - (Math.floor(Date.now() / 1000) % PERIOD);
console.log(`${totp(secret.replace(/\s/g, ''))}  (valid for ${left}s more)`);
