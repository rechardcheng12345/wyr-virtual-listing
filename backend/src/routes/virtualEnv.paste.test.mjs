import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mock } from 'node:test';

process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
const signer = crypto.generateKeyPairSync('ed25519');
process.env.VIRTUAL_ENV_SIGNING_KEY = signer.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
process.env.VIRTUAL_ENV_MAX_MB = '1';

const recipientKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const { encryptToText, fingerprint, encryptV2, parseV2, verifyV2, decryptV2 } = await import('../../../shared/virtualEnvFormat.js');
const { partsTextToBytes } = await import('../../../shared/venvText.js');
const recipientFp = fingerprint(recipientKeys.publicKey);

const files = [];
const s3 = new Map();
const pool = {
  async execute(sql, params) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('SELECT id, name, fingerprint FROM virtual_env_recipients WHERE fingerprint LIKE ?')) {
      return [recipientFp.startsWith(params[0].replace('%', '')) ? [{ id: 7, name: 'Client A', fingerprint: recipientFp }] : []];
    }
    if (q.startsWith('SELECT id, name FROM virtual_env_recipients WHERE fingerprint')) {
      return [params[0] === recipientFp ? [{ id: 7, name: 'Client A' }] : []];
    }
    if (q.startsWith('INSERT INTO virtual_env_files')) {
      const cols = q.match(/\(([^)]+)\) VALUES/)[1].split(',').map((c) => c.trim());
      const row = { id: files.length + 1, created_date: new Date().toISOString() };
      cols.forEach((c, i) => (row[c] = i < params.length ? params[i] : 'paste'));
      files.push(row);
      return [{ insertId: row.id }];
    }
    if (q.startsWith('SELECT') && q.includes('FROM virtual_env_files WHERE id = ?')) {
      return [files.filter((f) => f.id === Number(params[0]))];
    }
    throw new Error(`unexpected SQL: ${q}`);
  },
};

mock.module(new URL('../db/connection.js', import.meta.url).href, { defaultExport: pool });
mock.module(new URL('../services/s3.js', import.meta.url).href, {
  namedExports: {
    uploadToS3: async (key, body) => void s3.set(key, Buffer.from(body)),
    deleteFromS3: async (key) => void s3.delete(key),
    getObjectStream: async (key) => {
      const { Readable } = await import('node:stream');
      return Readable.from([s3.get(key)]);
    },
    getPresignedDownloadUrl: async (key) => `https://s3.example/${key}`,
  },
});

const { default: express } = await import('express');
const { default: virtualEnvRouter } = await import('./virtualEnv.js');
const { requireAuth, signToken } = await import('../middleware/auth.js');

const app = express();
app.use(express.json());
app.use('/api', requireAuth);
app.use('/api/virtual-env', virtualEnvRouter);
const server = app.listen(0);
const base = `http://localhost:${server.address().port}/api/virtual-env`;
const auth = { Authorization: `Bearer ${signToken({ id: 1, username: 'tester' })}` };

const paste = async (text, remark = '') => {
  const r = await fetch(`${base}/paste?remark=${encodeURIComponent(remark)}`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'text/plain' },
    body: text,
  });
  return { status: r.status, body: r.status === 204 ? await r.text() : await r.json(), row: files.at(-1) };
};

const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(200_000)]);
const text = encryptToText({ zipBuffer: zip, fileName: 'env.zip', recipientPublicKey: recipientKeys.publicKey, signingPrivateKey: signer.privateKey });

try {
  let r = await fetch(`${base}/paste`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: text });
  assert.equal(r.status, 401, 'paste requires login');

  r = await paste(`Hi, here it is:\n\n${text.replace(/\r\n/g, '\n')}\n\nThanks`, 'batch 1');
  assert.equal(r.status, 204, JSON.stringify(r.body));
  assert.equal(r.body, '', 'no response body');
  assert.equal(r.row.source, 'paste');
  assert.equal(r.row.original_name, 'env.zip');
  assert.equal(Number(r.row.size_bytes), zip.length);
  assert.equal(r.row.recipient_name, 'Client A');
  assert.equal(r.row.recipient_id, 7);
  assert.equal(r.row.remark, 'batch 1');
  assert.equal(r.row.uploaded_by, 'tester');

  const copied = await (await fetch(`${base}/${r.row.id}/text`, { headers: auth })).text();
  assert.equal(copied, text, 'the other side copies back the exact standard block, without the surrounding chat text');

  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  r = await paste(encryptToText({ zipBuffer: zip, fileName: 'x.zip', recipientPublicKey: other.publicKey, signingPrivateKey: signer.privateKey }));
  assert.equal(r.status, 204);
  assert.equal(r.row.recipient_name, 'Unregistered recipient');
  assert.equal(r.row.recipient_id, null);

  r = await paste(text.replace('File-Name: env.zip', 'File-Name: evil.zip'));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Signature check failed/);

  const stranger = crypto.generateKeyPairSync('ed25519');
  r = await paste(encryptToText({ zipBuffer: zip, fileName: 'f.zip', recipientPublicKey: recipientKeys.publicKey, signingPrivateKey: stranger.privateKey }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /unknown key/);

  r = await paste(recipientKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /private key/);

  r = await paste('just some plain text');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /No Virtual Env text found/);

  r = await paste(text.slice(0, text.length / 2));
  assert.equal(r.status, 400);

  const bigZip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(1.2 * 1024 * 1024)]);
  r = await paste(encryptToText({ zipBuffer: bigZip, fileName: 'big.zip', recipientPublicKey: recipientKeys.publicKey, signingPrivateKey: signer.privateKey }));
  assert.equal(r.status, 413, 'zip inside over the limit is rejected');

  r = await paste('A'.repeat(2 * 1024 * 1024));
  assert.equal(r.status, 413, 'oversized body rejected before parsing');

  assert.equal(files.length, 2, 'only the two valid pastes were stored');
  assert.equal(s3.size, 2);

  const pasteBytes = async (bytes, remark = '') => {
    const res = await fetch(`${base}/paste?remark=${encodeURIComponent(remark)}`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    return { status: res.status, body: res.status === 204 ? await res.text() : await res.json(), row: files.at(-1) };
  };

  const unsignedV2 = encryptV2({ zipBuffer: zip, fileName: 'secret-name.zip', recipientPublicKey: recipientKeys.publicKey });
  r = await pasteBytes(unsignedV2, 'batch 2');
  assert.equal(r.status, 204, JSON.stringify(r.body));
  assert.equal(r.body, '', 'no response body');
  assert.equal(r.row.source, 'paste');
  assert.match(r.row.original_name, /^venv-[0-9a-f]{8}$/, 'real file name is not known to the portal');
  assert.equal(r.row.recipient_name, 'Client A');
  assert.equal(r.row.remark, 'batch 2');

  const storedText = await (await fetch(`${base}/${r.row.id}/text`, { headers: auth })).text();
  assert.ok(storedText.startsWith('-----BEGIN VENV2 1/1 '), 'stored as one signed part');
  assert.ok(!storedText.includes('secret-name'));
  const fromPortal = verifyV2(parseV2(Buffer.from(partsTextToBytes(storedText).bytes)), [signer.publicKey]);
  const opened = decryptV2(fromPortal, recipientKeys.privateKey);
  assert.equal(opened.fileName, 'secret-name.zip');
  assert.deepEqual(opened.zip, zip, 'the recipient can decrypt what the portal stored');

  r = await pasteBytes(Buffer.from('not venv data at all'));
  assert.equal(r.status, 400);

  const tampered = Buffer.from(unsignedV2);
  tampered[tampered.length - 5] ^= 1;
  r = await pasteBytes(tampered);
  assert.equal(r.status, 204, 'portal cannot detect ciphertext damage (no key); the decoder will');

  const bigV2 = encryptV2({ zipBuffer: Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(1.2 * 1024 * 1024)]), fileName: 'b.zip', recipientPublicKey: recipientKeys.publicKey });
  r = await pasteBytes(bigV2);
  assert.equal(r.status, 413);

  console.log('virtual-env paste: all tests passed');
} finally {
  server.close();
}
