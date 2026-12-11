import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  encryptToText,
  toText,
  parseText,
  verify,
  assertRecipient,
  decrypt,
  fingerprint,
  isZip,
  sanitizeFileName,
  assertRecipientPublicKey,
  VirtualEnvError,
} from './virtualEnvFormat.js';

const recipient = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const signer = crypto.generateKeyPairSync('ed25519');
const fakeSigner = crypto.generateKeyPairSync('ed25519');

const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), crypto.randomBytes(200_000)]);

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof VirtualEnvError, `expected VirtualEnvError, got ${e}`);
    return e.code;
  }
  return null;
};

const text = encryptToText({
  zipBuffer: zip,
  fileName: 'client_env.zip',
  recipientPublicKey: recipient.publicKey,
  signingPrivateKey: signer.privateKey,
});

assert.ok(text.startsWith('-----BEGIN VIRTUAL ENV-----\r\n'));
assert.ok(text.includes('File-Name: client_env.zip'));
assert.ok(text.includes(`Recipient: ${fingerprint(recipient.publicKey)}`));
assert.ok(text.split('\r\n').every((l) => l.length <= 100), 'lines are wrapped');

const parsed = verify(parseText(text), [signer.publicKey]);
assertRecipient(parsed, recipient.publicKey);
assert.deepEqual(decrypt(parsed, recipient.privateKey), zip, 'round trip returns identical bytes');
assert.equal(parsed.fileName, 'client_env.zip');

const wrapped = `Hi, here is the file:\n\n${text.replace(/\r\n/g, '\n').replace(/^([A-Za-z0-9+/=]{76})$/gm, '$1   ')}\n\nThanks`;
assert.deepEqual(
  decrypt(verify(parseText(wrapped), [signer.publicKey]), recipient.privateKey),
  zip,
  'surrounding text, LF endings and trailing spaces are tolerated'
);

const [head, rest] = text.split('\r\n\r\n');
const bodyOnly = rest.replace('-----END VIRTUAL ENV-----', '').replace(/\s+/g, '');
const rewrapped = `${head}\n\n${bodyOnly.match(/.{1,64}/g).join('\n')}\n-----END VIRTUAL ENV-----`;
assert.deepEqual(
  decrypt(verify(parseText(rewrapped), [signer.publicKey]), recipient.privateKey),
  zip,
  'body re-wrapped at a different width still decrypts'
);

assert.equal(toText(parseText(text)), text, 'toText reproduces the original block exactly');
assert.equal(toText(parseText(wrapped)), text, 'toText strips surrounding text and restores the standard layout');
assert.equal(toText(parseText(rewrapped)), text, 'toText restores line wrapping');

const unicode = encryptToText({
  zipBuffer: zip,
  fileName: '環境 файл.zip',
  recipientPublicKey: recipient.publicKey,
  signingPrivateKey: signer.privateKey,
});
assert.ok(/^[\x00-\x7f]*$/.test(unicode), 'output is pure ASCII');
assert.equal(verify(parseText(unicode), [signer.publicKey]).fileName, '環境 файл.zip');

assert.equal(code(() => verify(parseText(text), [fakeSigner.publicKey])), 'UNKNOWN_SIGNER');

const tamperedHeader = text.replace('File-Name: client_env.zip', 'File-Name: evil.zip');
assert.equal(code(() => verify(parseText(tamperedHeader), [signer.publicKey])), 'BAD_SIGNATURE');

const lines = text.split('\r\n');
const mid = lines.findIndex((l, i) => i > 9 && l.length === 76);
const flipped = [...lines];
flipped[mid] = (flipped[mid][0] === 'A' ? 'B' : 'A') + flipped[mid].slice(1);
assert.equal(code(() => verify(parseText(flipped.join('\r\n')), [signer.publicKey])), 'BAD_SIGNATURE');

const truncated = [...lines.slice(0, mid), ...lines.slice(-2)].join('\r\n');
assert.ok(['DAMAGED', 'BAD_SIGNATURE'].includes(code(() => verify(parseText(truncated), [signer.publicKey]))));

assert.equal(code(() => parseText(text.slice(0, text.length / 2))), 'INCOMPLETE');
assert.equal(code(() => parseText('hello')), 'NOT_FOUND');
assert.equal(code(() => parseText(text.replace(/^[A-Za-z0-9+/]{10}/m, '!!!!!!!!!!'))), 'DAMAGED');

assert.equal(code(() => assertRecipient(parsed, other.publicKey)), 'WRONG_RECIPIENT');
assert.equal(code(() => decrypt(parsed, other.privateKey)), 'WRONG_RECIPIENT');

const small = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
assert.equal(code(() => assertRecipientPublicKey(small.publicKey)), 'BAD_PUBLIC_KEY');
assert.equal(code(() => assertRecipientPublicKey(signer.publicKey)), 'BAD_PUBLIC_KEY');
assert.equal(code(() => assertRecipientPublicKey('not a key')), 'BAD_PUBLIC_KEY');

const pemText = recipient.publicKey.export({ type: 'spki', format: 'pem' });
const pemBody = pemText.split('\n').filter((l) => l && !l.startsWith('-----')).join('');
for (const [label, variant] of Object.entries({
  indented: pemText.split('\n').map((l) => `    ${l}`).join('\n'),
  'one line': pemText.replace(/\n/g, ' '),
  'body only': pemBody,
  'body only, wrapped oddly': pemBody.match(/.{1,50}/g).join('\r\n'),
  'surrounding text': `Here is my key:\n\n${pemText}\nThanks!`,
  pkcs1: recipient.publicKey.export({ type: 'pkcs1', format: 'pem' }),
})) {
  assert.equal(fingerprint(assertRecipientPublicKey(variant)), fingerprint(recipient.publicKey), `accepts ${label}`);
}
assert.match(
  (() => { try { assertRecipientPublicKey(recipient.privateKey.export({ type: 'pkcs8', format: 'pem' })); } catch (e) { return e.message; } })(),
  /PRIVATE key/
);
assert.equal(fingerprint(pemText), fingerprint(recipient.publicKey), 'fingerprint is the same for PEM and KeyObject');

assert.ok(isZip(zip));
assert.ok(isZip(Buffer.from([0x50, 0x4b, 0x05, 0x06])));
assert.ok(!isZip(Buffer.from('hello world')));

assert.equal(sanitizeFileName('..\\..\\Windows\\evil.zip'), 'evil.zip');
assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
assert.equal(sanitizeFileName('a<b>:c?.zip'), 'a_b__c_.zip');
assert.equal(sanitizeFileName(''), 'virtual_env.zip');
assert.equal(sanitizeFileName('...'), 'virtual_env.zip');

const big = crypto.randomBytes(50 * 1024 * 1024);
big.write('PK\x03\x04', 0, 'latin1');
let t = Date.now();
const bigText = encryptToText({
  zipBuffer: big,
  fileName: 'big.zip',
  recipientPublicKey: recipient.publicKey,
  signingPrivateKey: signer.privateKey,
});
const encMs = Date.now() - t;
t = Date.now();
assert.deepEqual(decrypt(verify(parseText(bigText), [signer.publicKey]), recipient.privateKey), big);
const decMs = Date.now() - t;
console.log(`50 MB: text ${(bigText.length / 1024 / 1024).toFixed(1)} MB, encrypt ${encMs} ms, decrypt ${decMs} ms`);

console.log('virtualEnvFormat: all tests passed');
