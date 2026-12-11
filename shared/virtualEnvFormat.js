import crypto from 'node:crypto';

export const FORMAT_VERSION = 1;
export const BEGIN_LINE = '-----BEGIN VIRTUAL ENV-----';
export const END_LINE = '-----END VIRTUAL ENV-----';
export const MIN_RSA_BITS = 3072;

const HEADER_FIELDS = ['Version', 'Key-Id', 'Recipient', 'File-Name', 'File-Size', 'SHA256', 'Created'];
const IV_LEN = 12;
const TAG_LEN = 16;
const SIG_LEN = 64;
const LINE_LEN = 76;

export class VirtualEnvError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VirtualEnvError';
    this.code = code;
  }
}

function toKeyObject(key, kind) {
  if (key instanceof crypto.KeyObject) return key;
  return kind === 'public' ? crypto.createPublicKey(key) : crypto.createPrivateKey(key);
}

export function fingerprint(publicKey) {
  const der = toKeyObject(publicKey, 'public').export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

export function signingKeyId(signingPublicKey) {
  return fingerprint(signingPublicKey).slice(0, 16);
}

export function formatFingerprint(fp) {
  return fp.match(/.{1,4}/g).join(' ');
}

export function normalizePublicKeyPem(text) {
  const src = String(text ?? '');
  if (/PRIVATE KEY-----/.test(src)) {
    throw new VirtualEnvError(
      'BAD_PUBLIC_KEY',
      'That is a PRIVATE key. Never share it. Paste the PUBLIC key instead (run "node venv-decoder.js pubkey" to show it).'
    );
  }
  if (/^\s*ssh-rsa\s/.test(src)) {
    throw new VirtualEnvError('BAD_PUBLIC_KEY', 'SSH keys are not supported. Paste the key printed by "node venv-decoder.js init".');
  }
  const block = src.match(/-----BEGIN (RSA )?PUBLIC KEY-----([\s\S]*?)-----END \1?PUBLIC KEY-----/);
  const label = block?.[1] ? 'RSA PUBLIC KEY' : 'PUBLIC KEY';
  const body = (block ? block[2] : src).replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return src;
  return `-----BEGIN ${label}-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
}

export function assertRecipientPublicKey(publicKey) {
  let key;
  try {
    key = toKeyObject(typeof publicKey === 'string' ? normalizePublicKeyPem(publicKey) : publicKey, 'public');
  } catch (err) {
    if (err instanceof VirtualEnvError) throw err;
    throw new VirtualEnvError('BAD_PUBLIC_KEY', 'Not a valid public key (expected a PEM "BEGIN PUBLIC KEY" block).');
  }
  if (key.asymmetricKeyType !== 'rsa') {
    throw new VirtualEnvError('BAD_PUBLIC_KEY', 'Recipient key must be an RSA public key.');
  }
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
    throw new VirtualEnvError('BAD_PUBLIC_KEY', `Recipient key must be at least ${MIN_RSA_BITS} bits.`);
  }
  return key;
}

export function sanitizeFileName(name) {
  const base = String(name ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 200);
  return base || 'virtual_env.zip';
}

export function isZip(buffer) {
  if (!buffer || buffer.length < 4) return false;
  return buffer[0] === 0x50 && buffer[1] === 0x4b &&
    ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06));
}

function encodeHeaderValue(value) {
  return String(value).replace(/[^\x20-\x7e]|%/gu, (c) => encodeURIComponent(c));
}

function decodeHeaderValue(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function canonicalHeader(headers) {
  return HEADER_FIELDS.map((f) => `${f}: ${headers[f]}`).join('\n');
}

function signedMessage(header, payload) {
  return Buffer.concat([Buffer.from(header, 'utf8'), Buffer.from([0]), payload]);
}

export function encryptToText({ zipBuffer, fileName, recipientPublicKey, signingPrivateKey, created = new Date() }) {
  const recipientKey = assertRecipientPublicKey(recipientPublicKey);
  const signKey = toKeyObject(signingPrivateKey, 'private');
  if (signKey.asymmetricKeyType !== 'ed25519') {
    throw new VirtualEnvError('BAD_SIGNING_KEY', 'Signing key must be Ed25519.');
  }

  const headers = {
    'Version': String(FORMAT_VERSION),
    'Key-Id': signingKeyId(crypto.createPublicKey(signKey)),
    'Recipient': fingerprint(recipientKey),
    'File-Name': encodeHeaderValue(sanitizeFileName(fileName)),
    'File-Size': String(zipBuffer.length),
    'SHA256': crypto.createHash('sha256').update(zipBuffer).digest('hex'),
    'Created': created.toISOString(),
  };
  const header = canonicalHeader(headers);

  const aesKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(header, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(zipBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();

  const wrappedKey = crypto.publicEncrypt(
    { key: recipientKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    aesKey
  );
  aesKey.fill(0);

  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(wrappedKey.length);
  const payload = Buffer.concat([lenBuf, wrappedKey, iv, tag, ciphertext]);
  const signature = crypto.sign(null, signedMessage(header, payload), signKey);

  const body = Buffer.concat([payload, signature]).toString('base64');
  const lines = [];
  for (let i = 0; i < body.length; i += LINE_LEN) lines.push(body.slice(i, i + LINE_LEN));

  return [BEGIN_LINE, ...header.split('\n'), '', ...lines, END_LINE, ''].join('\r\n');
}

export function parseText(text) {
  const src = String(text ?? '');
  const start = src.indexOf(BEGIN_LINE);
  if (start === -1) {
    throw new VirtualEnvError('NOT_FOUND', 'No Virtual Env text found.');
  }
  const end = src.indexOf(END_LINE, start + BEGIN_LINE.length);
  if (end === -1) {
    throw new VirtualEnvError('INCOMPLETE', 'Text is incomplete (the END line is missing). Copy it again.');
  }
  const inner = src.slice(start + BEGIN_LINE.length, end).replace(/\r\n?/g, '\n');
  const sep = inner.search(/\n[ \t]*\n/);
  if (sep === -1) {
    throw new VirtualEnvError('DAMAGED', 'Text is damaged (header not found). Copy it again.');
  }

  const headers = {};
  for (const line of inner.slice(0, sep).split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9-]+)\s*:\s?(.*?)\s*$/);
    if (m) headers[m[1]] = m[2];
  }
  for (const f of HEADER_FIELDS) {
    if (headers[f] === undefined) {
      throw new VirtualEnvError('DAMAGED', `Text is damaged (missing "${f}"). Copy it again.`);
    }
  }
  if (headers.Version !== String(FORMAT_VERSION)) {
    throw new VirtualEnvError('UNSUPPORTED', `Unsupported format version ${headers.Version}. Update venv-decoder.`);
  }

  const b64 = inner.slice(sep).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new VirtualEnvError('DAMAGED', 'Text is damaged (invalid characters in the body). Copy it again.');
  }
  const body = Buffer.from(b64, 'base64');
  if (body.length < 2 + IV_LEN + TAG_LEN + SIG_LEN) {
    throw new VirtualEnvError('DAMAGED', 'Text is damaged (body too short). Copy it again.');
  }

  const payload = body.subarray(0, body.length - SIG_LEN);
  const signature = body.subarray(body.length - SIG_LEN);
  const wrappedLen = payload.readUInt16BE(0);
  if (payload.length < 2 + wrappedLen + IV_LEN + TAG_LEN) {
    throw new VirtualEnvError('DAMAGED', 'Text is damaged (body too short). Copy it again.');
  }

  return {
    headers,
    header: canonicalHeader(headers),
    payload,
    signature,
    fileName: sanitizeFileName(decodeHeaderValue(headers['File-Name'])),
    fileSize: Number(headers['File-Size']),
    recipient: headers.Recipient,
    keyId: headers['Key-Id'],
  };
}

export function verify(parsed, trustedSigningKeys) {
  const keys = trustedSigningKeys.map((k) => toKeyObject(k, 'public'));
  const signer = keys.find((k) => signingKeyId(k) === parsed.keyId);
  if (!signer) {
    throw new VirtualEnvError(
      'UNKNOWN_SIGNER',
      `Signed by an unknown key (${parsed.keyId}). This text did not come from the Virtual Env app, or venv-decoder needs updating.`
    );
  }
  const ok = crypto.verify(null, signedMessage(parsed.header, parsed.payload), signer, parsed.signature);
  if (!ok) {
    throw new VirtualEnvError(
      'BAD_SIGNATURE',
      'Signature check failed: the text was changed or did not come from the Virtual Env app.'
    );
  }
  return parsed;
}

export function assertRecipient(parsed, recipientPublicKey) {
  const fp = fingerprint(recipientPublicKey);
  if (fp !== parsed.recipient) {
    throw new VirtualEnvError(
      'WRONG_RECIPIENT',
      `This text was made for a different recipient (${formatFingerprint(parsed.recipient.slice(0, 16))}…), not this key (${formatFingerprint(fp.slice(0, 16))}…).`
    );
  }
}

export function decrypt(parsed, recipientPrivateKey) {
  const key = toKeyObject(recipientPrivateKey, 'private');
  const { payload } = parsed;
  const wrappedLen = payload.readUInt16BE(0);
  let off = 2;
  const wrappedKey = payload.subarray(off, (off += wrappedLen));
  const iv = payload.subarray(off, (off += IV_LEN));
  const tag = payload.subarray(off, (off += TAG_LEN));
  const ciphertext = payload.subarray(off);

  let aesKey;
  try {
    aesKey = crypto.privateDecrypt(
      { key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      wrappedKey
    );
  } catch {
    throw new VirtualEnvError('WRONG_RECIPIENT', 'Could not unlock the file with this private key.');
  }

  let zip;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(parsed.header, 'utf8'));
    decipher.setAuthTag(tag);
    zip = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new VirtualEnvError('DAMAGED', 'Text is damaged and could not be decrypted. Copy it again.');
  } finally {
    aesKey.fill(0);
  }

  const sha = crypto.createHash('sha256').update(zip).digest('hex');
  if (zip.length !== parsed.fileSize || sha !== parsed.headers.SHA256) {
    throw new VirtualEnvError('HASH_MISMATCH', 'Decrypted file does not match its checksum.');
  }
  return zip;
}
