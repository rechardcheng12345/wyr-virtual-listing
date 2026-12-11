import fs from 'node:fs';

const PEM_BLOCK = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g;

export function splitPublicKeys(pemText) {
  return (pemText.match(PEM_BLOCK) ?? []).map((block) => `${block}\n`);
}

export function loadTrustedKeys() {
  const pemText =
    typeof __TRUSTED_KEYS_PEM__ !== 'undefined'
      ? __TRUSTED_KEYS_PEM__
      : fs.readFileSync(new URL('./trusted-keys.pem', import.meta.url), 'utf8');
  return splitPublicKeys(pemText);
}
