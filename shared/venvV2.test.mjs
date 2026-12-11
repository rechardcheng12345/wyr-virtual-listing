import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  encode16384,
  decode16384,
  bytesToParts,
  findParts,
  collectParts,
  missingParts,
  assembleSet,
  partsTextToBytes,
  hasParts,
  VenvTextError,
} from './venvText.js';
import {
  encryptV2,
  parseV2,
  signV2,
  verifyV2,
  assertRecipientV2,
  decryptV2,
  VirtualEnvError,
} from './virtualEnvFormat.js';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof VenvTextError || e instanceof VirtualEnvError, `unexpected ${e}`);
    return e.code;
  }
  return null;
};

for (let n = 0; n < 64; n++) {
  const b = crypto.randomBytes(n);
  const t = encode16384(b);
  assert.deepEqual(Buffer.from(decode16384(t)), b, `round trip length ${n}`);
  assert.equal(t.replace(/=$/, '').length, Math.ceil((n * 8) / 14), `char count for ${n} bytes`);
  for (const ch of t.replace(/=$/, '')) {
    const c = ch.charCodeAt(0);
    assert.ok(c >= 0x4e00 && c <= 0x8dff, 'only CJK U+4E00..U+8DFF');
  }
}
assert.equal(decode16384('一 丁\n').length, 3, 'whitespace ignored');
assert.equal(code(() => decode16384('abc')), 'DAMAGED');

const recipient = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const signer = crypto.generateKeyPairSync('ed25519');
const fake = crypto.generateKeyPairSync('ed25519');

const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(135168 - 4)]);
const unsignedBytes = encryptV2({ zipBuffer: zip, fileName: '環境 image123.zip', recipientPublicKey: recipient.publicKey });
const unsigned = parseV2(unsignedBytes);
assert.equal(unsigned.signed, false);
assert.ok(!unsignedBytes.includes(Buffer.from('image123')), 'file name is not visible in the data');
assert.equal(code(() => verifyV2(unsigned, [signer.publicKey])), 'UNSIGNED');

const signedBytes = signV2(unsigned, signer.privateKey);
assert.equal(signedBytes.length, unsignedBytes.length + 72);
const signed = verifyV2(parseV2(signedBytes), [signer.publicKey]);
assertRecipientV2(signed, recipient.publicKey);
const out = decryptV2(signed, recipient.privateKey);
assert.equal(out.fileName, '環境 image123.zip');
assert.deepEqual(out.zip, zip);

assert.deepEqual(signV2(parseV2(signedBytes), signer.privateKey), signedBytes, 're-signing is stable');
assert.equal(code(() => verifyV2(parseV2(signedBytes), [fake.publicKey])), 'UNKNOWN_SIGNER');
assert.equal(code(() => assertRecipientV2(signed, other.publicKey)), 'WRONG_RECIPIENT');
assert.equal(code(() => decryptV2(signed, other.privateKey)), 'WRONG_RECIPIENT');

const flipped = Buffer.from(signedBytes);
flipped[500] ^= 1;
assert.equal(code(() => verifyV2(parseV2(flipped), [signer.publicKey])), 'BAD_SIGNATURE');
const recip = Buffer.from(signedBytes);
recip[6] ^= 1;
assert.equal(code(() => verifyV2(parseV2(recip), [signer.publicKey])), 'BAD_SIGNATURE', 'recipient prefix is covered by the signature');
assert.equal(code(() => parseV2(Buffer.from('hello world'))), 'DAMAGED');

const parts = bytesToParts(signedBytes, { setId: 'a1b2c3d4', partChars: 50000 });
assert.equal(parts.length, 2);
assert.ok(parts[0].startsWith('-----BEGIN VENV2 1/2 a1b2c3d4 '));
const totalChars = parts.join('\r\n').length;
console.log(`132 KB zip: ${parts.length} parts, ${totalChars.toLocaleString('en-US')} characters in total (part 1: ${parts[0].length.toLocaleString('en-US')})`);
assert.ok(totalChars < 78000, 'about 77.5k characters for a 132 KB zip');

const reversed = `${parts[1]}\n\nsome chat text\n${parts[0]}`;
assert.ok(hasParts(reversed));
assert.deepEqual(Buffer.from(partsTextToBytes(reversed).bytes), signedBytes, 'parts in any order, with surrounding text');

const sets = collectParts(findParts(parts[0]));
const [set] = sets.values();
assert.deepEqual(missingParts(set), [2]);
assert.equal(code(() => assembleSet(set)), 'MISSING');
collectParts(findParts(parts[1]), sets);
assert.deepEqual(Buffer.from(assembleSet(set)), signedBytes, 'parts pasted one at a time');

const damaged = parts[0].replace(/(\r\n)(.)/, (m, nl, ch) => nl + String.fromCharCode(ch.charCodeAt(0) ^ 1));
assert.equal(code(() => findParts(damaged)), 'DAMAGED');
assert.equal(code(() => findParts(parts[0].slice(0, 1000))), 'INCOMPLETE');
const otherSet = bytesToParts(signedBytes, { setId: 'ffff0000', partChars: 50000 });
assert.equal(code(() => partsTextToBytes(parts[0] + otherSet[1])), 'MIXED');

const single = bytesToParts(signedBytes, { setId: 'a1b2c3d4', partChars: 0 });
assert.equal(single.length, 1);
assert.deepEqual(Buffer.from(partsTextToBytes(single[0]).bytes), signedBytes);

const tiny = bytesToParts(signV2(parseV2(encryptV2({ zipBuffer: Buffer.from('PK\x05\x06'), fileName: 'e.zip', recipientPublicKey: recipient.publicKey })), signer.privateKey), { setId: '00000000', partChars: 7 });
assert.deepEqual(decryptV2(verifyV2(parseV2(Buffer.from(partsTextToBytes(tiny.reverse().join('\n')).bytes)), [signer.publicKey]), recipient.privateKey).zip, Buffer.from('PK\x05\x06'), 'many tiny parts');

console.log('venv v2 (Base16384 + parts): all tests passed');
