import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signingKeyId } from '../../shared/virtualEnvFormat.js';
import { splitPublicKeys } from '../../tools/venv-decoder/src/trustedKeys.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const envPath = path.join(root, '.env');
const trustedPath = path.join(root, 'tools/venv-decoder/src/trusted-keys.pem');
const rotate = process.argv.includes('--rotate');

const env = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
const existing = env.match(/^VIRTUAL_ENV_SIGNING_KEY=(.+)$/m)?.[1]?.trim();
const trusted = fs.existsSync(trustedPath) ? splitPublicKeys(fs.readFileSync(trustedPath, 'utf8')) : [];

function publicPemOf(privateKey) {
  return crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
}

function trust(publicPem) {
  const id = signingKeyId(publicPem);
  if (!trusted.some((k) => signingKeyId(k) === id)) {
    trusted.push(publicPem);
    fs.writeFileSync(trustedPath, trusted.map((k) => `${k.trim()}\n`).join(''));
    console.log(`Added key ${id} to ${path.relative(root, trustedPath)}`);
  }
  return id;
}

if (existing && !rotate) {
  const key = crypto.createPrivateKey({ key: Buffer.from(existing, 'base64'), format: 'der', type: 'pkcs8' });
  const id = trust(publicPemOf(key));
  console.log(`VIRTUAL_ENV_SIGNING_KEY already set (Key-Id ${id}). Use --rotate to replace it.`);
  process.exit(0);
}

const { privateKey } = crypto.generateKeyPairSync('ed25519');
const der = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const line = `VIRTUAL_ENV_SIGNING_KEY=${der}`;
const nextEnv = existing
  ? env.replace(/^VIRTUAL_ENV_SIGNING_KEY=.+$/m, line)
  : `${env}${env.endsWith('\n') || env === '' ? '' : '\n'}${line}\n`;
fs.writeFileSync(envPath, nextEnv);

const id = trust(publicPemOf(privateKey));
console.log(`${existing ? 'Rotated' : 'Created'} VIRTUAL_ENV_SIGNING_KEY in .env (Key-Id ${id}).`);
console.log('Copy the same VIRTUAL_ENV_SIGNING_KEY line to the production .env, then rebuild venv-decoder.');
