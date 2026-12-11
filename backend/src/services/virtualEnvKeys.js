import crypto from 'node:crypto';
import { signingKeyId } from '../../../shared/virtualEnvFormat.js';

let cached;

export function getSigningKey() {
  const raw = process.env.VIRTUAL_ENV_SIGNING_KEY?.trim();
  if (!raw) return null;
  if (cached?.raw !== raw) {
    const key = crypto.createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('VIRTUAL_ENV_SIGNING_KEY must be an Ed25519 key');
    cached = { raw, key, id: signingKeyId(crypto.createPublicKey(key)) };
  }
  return cached;
}
