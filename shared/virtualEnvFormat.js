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

  return serialize(header, payload, signature);
}

function serialize(header, payload, signature) {
  const body = Buffer.concat([payload, signature]).toString('base64');
  const lines = [];
  for (let i = 0; i < body.length; i += LINE_LEN) lines.push(body.slice(i, i + LINE_LEN));
  return [BEGIN_LINE, ...header.split('\n'), '', ...lines, END_LINE, ''].join('\r\n');
}

export function toText(parsed) {
  return serialize(parsed.header, parsed.payload, parsed.signature);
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

const V2_MAGIC = [0x56, 0x45];
const V2_VERSION = 2;
const V2_PREFIX_LEN = 4 + 8;
const V2_KEY_ID_LEN = 8;
const V2_TRAILER_LEN = V2_KEY_ID_LEN + SIG_LEN;

export function recipientPrefix(publicKey) {
  return fingerprint(publicKey).slice(0, 16);
}

function v2Aad(bytes) {
  return Buffer.concat([bytes.subarray(0, 3), bytes.subarray(4, V2_PREFIX_LEN)]);
}

export function encryptV2({ zipBuffer, fileName, recipientPublicKey }) {
  const recipientKey = assertRecipientPublicKey(recipientPublicKey);
  const name = Buffer.from(sanitizeFileName(fileName), 'utf8');
  if (name.length > 0xffff) throw new VirtualEnvError('BAD_INPUT', 'File name is too long.');

  const prefix = Buffer.alloc(V2_PREFIX_LEN);
  prefix[0] = V2_MAGIC[0];
  prefix[1] = V2_MAGIC[1];
  prefix[2] = V2_VERSION;
  prefix[3] = 0;
  Buffer.from(recipientPrefix(recipientKey), 'hex').copy(prefix, 4);

  const nameLen = Buffer.alloc(2);
  nameLen.writeUInt16BE(name.length);
  const sha = crypto.createHash('sha256').update(zipBuffer).digest();
  const inner = Buffer.concat([nameLen, name, sha, zipBuffer]);

  const aesKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv, { authTagLength: TAG_LEN });
  cipher.setAAD(v2Aad(prefix));
  const ciphertext = Buffer.concat([cipher.update(inner), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrappedKey = crypto.publicEncrypt(
    { key: recipientKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    aesKey
  );
  aesKey.fill(0);

  const wrappedLen = Buffer.alloc(2);
  wrappedLen.writeUInt16BE(wrappedKey.length);
  return Buffer.concat([prefix, wrappedLen, wrappedKey, iv, tag, ciphertext]);
}

export function parseV2(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.length < V2_PREFIX_LEN + 2 || bytes[0] !== V2_MAGIC[0] || bytes[1] !== V2_MAGIC[1]) {
    throw new VirtualEnvError('DAMAGED', 'This is not Virtual Env data (or it is damaged). Copy it again.');
  }
  if (bytes[2] !== V2_VERSION) {
    throw new VirtualEnvError('UNSUPPORTED', `Unsupported format version ${bytes[2]}. Update venv-decoder.`);
  }
  const signed = (bytes[3] & 1) === 1;
  const end = signed ? bytes.length - V2_TRAILER_LEN : bytes.length;
  const wrappedLen = bytes.readUInt16BE(V2_PREFIX_LEN);
  const fixed = V2_PREFIX_LEN + 2 + wrappedLen + IV_LEN + TAG_LEN;
  if (end < fixed) throw new VirtualEnvError('DAMAGED', 'Data is too short (damaged or incomplete). Copy it again.');

  let off = V2_PREFIX_LEN + 2;
  const wrappedKey = bytes.subarray(off, (off += wrappedLen));
  const iv = bytes.subarray(off, (off += IV_LEN));
  const tag = bytes.subarray(off, (off += TAG_LEN));
  const ciphertext = bytes.subarray(off, end);

  const unsigned = Buffer.from(bytes.subarray(0, end));
  unsigned[3] = 0;

  return {
    version: V2_VERSION,
    bytes,
    unsigned,
    signed,
    recipient: bytes.subarray(4, V2_PREFIX_LEN).toString('hex'),
    keyId: signed ? bytes.subarray(end, end + V2_KEY_ID_LEN).toString('hex') : null,
    signature: signed ? bytes.subarray(end + V2_KEY_ID_LEN) : null,
    wrappedKey,
    iv,
    tag,
    ciphertext,
    encryptedSize: ciphertext.length,
  };
}

export function signV2(parsed, signingPrivateKey) {
  const signKey = toKeyObject(signingPrivateKey, 'private');
  const keyId = Buffer.from(signingKeyId(crypto.createPublicKey(signKey)), 'hex');
  const signature = crypto.sign(null, Buffer.concat([parsed.unsigned, keyId]), signKey);
  const out = Buffer.concat([parsed.unsigned, keyId, signature]);
  out[3] = 1;
  return out;
}

export function verifyV2(parsed, trustedSigningKeys) {
  if (!parsed.signed) {
    throw new VirtualEnvError(
      'UNSIGNED',
      'This text has not been through the Virtual Env portal yet (it is not signed). Paste it into the portal first, then copy it from there.'
    );
  }
  const keys = trustedSigningKeys.map((k) => toKeyObject(k, 'public'));
  const signer = keys.find((k) => signingKeyId(k) === parsed.keyId);
  if (!signer) {
    throw new VirtualEnvError(
      'UNKNOWN_SIGNER',
      `Signed by an unknown key (${parsed.keyId}). This text did not come from the Virtual Env app, or venv-decoder needs updating.`
    );
  }
  const message = Buffer.concat([parsed.unsigned, Buffer.from(parsed.keyId, 'hex')]);
  if (!crypto.verify(null, message, signer, parsed.signature)) {
    throw new VirtualEnvError(
      'BAD_SIGNATURE',
      'Signature check failed: the text was changed or did not come from the Virtual Env app.'
    );
  }
  return parsed;
}

export function assertRecipientV2(parsed, recipientPublicKey) {
  const mine = recipientPrefix(recipientPublicKey);
  if (mine !== parsed.recipient) {
    throw new VirtualEnvError(
      'WRONG_RECIPIENT',
      `This text was made for a different recipient (${formatFingerprint(parsed.recipient)}…), not this key (${formatFingerprint(mine)}…).`
    );
  }
}

export function decryptV2(parsed, recipientPrivateKey) {
  const key = toKeyObject(recipientPrivateKey, 'private');
  let aesKey;
  try {
    aesKey = crypto.privateDecrypt(
      { key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      parsed.wrappedKey
    );
  } catch {
    throw new VirtualEnvError('WRONG_RECIPIENT', 'Could not unlock the file with this private key.');
  }
  let inner;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, parsed.iv, { authTagLength: TAG_LEN });
    decipher.setAAD(v2Aad(parsed.unsigned));
    decipher.setAuthTag(parsed.tag);
    inner = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
  } catch {
    throw new VirtualEnvError('DAMAGED', 'Text is damaged and could not be decrypted. Copy it again.');
  } finally {
    aesKey.fill(0);
  }
  const nameLen = inner.readUInt16BE(0);
  const fileName = sanitizeFileName(inner.subarray(2, 2 + nameLen).toString('utf8'));
  const sha = inner.subarray(2 + nameLen, 2 + nameLen + 32);
  const zip = inner.subarray(2 + nameLen + 32);
  if (!crypto.createHash('sha256').update(zip).digest().equals(sha)) {
    throw new VirtualEnvError('HASH_MISMATCH', 'Decrypted file does not match its checksum.');
  }
  return { fileName, zip };
}
