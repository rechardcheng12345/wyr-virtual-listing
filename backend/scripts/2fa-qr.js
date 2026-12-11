import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import pool from '../src/db/connection.js';
import { generateSecret, encryptSecret, otpauthUrl } from '../src/services/totp.js';

const args = process.argv.slice(2);
const username = args.find((a) => !a.startsWith('--'));
const reset = args.includes('--new');
const outArg = args.find((a) => a.startsWith('--out='))?.slice(6);

if (!username) {
  console.error('Usage: node backend/scripts/2fa-qr.js <username> [--new] [--out=path.png]');
  console.error('  --new   replace an existing 2FA setup (the old authenticator entry stops working)');
  process.exit(1);
}

try {
  const [rows] = await pool.execute('SELECT id, username, require_2fa, totp_enabled FROM users WHERE username = ?', [username]);
  const user = rows[0];
  if (!user) throw new Error(`User "${username}" not found.`);
  if (!user.require_2fa) console.warn(`Note: "${username}" has require_2fa = 0, so login will not ask for a code.`);
  if (user.totp_enabled && !reset) {
    throw new Error(`"${username}" already has 2FA set up. Use --new to replace it (the old app entry stops working).`);
  }

  const secret = generateSecret();
  await pool.execute('UPDATE users SET totp_secret = ?, totp_enabled = 1, totp_last_step = NULL WHERE id = ?', [
    encryptSecret(secret),
    user.id,
  ]);

  const url = otpauthUrl(secret, user.username);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const out = path.resolve(outArg ?? path.join(root, `2fa-${user.username.replace(/[^a-zA-Z0-9._-]/g, '_')}.png`));
  await QRCode.toFile(out, url, { margin: 2, width: 320 });

  console.log(await QRCode.toString(url, { type: 'terminal', small: true }));
  console.log(`2FA set up for ${user.username}.`);
  console.log(`QR code image: ${out}`);
  console.log(`Setup key (manual entry, time based): ${secret}`);
  console.log('Scan it with the authenticator app, then delete the image. Next login asks for the 6-digit code.');
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
