import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptToText, fingerprint, formatFingerprint } from '../../../shared/virtualEnvFormat.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../../..');
const bundle = path.resolve(here, '../dist/venv-decoder.js');
const entry = fs.existsSync(bundle) ? bundle : path.resolve(here, '../src/cli.js');

const envText = fs.readFileSync(path.join(projectRoot, '.env'), 'utf8');
const signingB64 = envText.match(/^VIRTUAL_ENV_SIGNING_KEY=(.+)$/m)?.[1]?.trim();
assert.ok(signingB64, 'VIRTUAL_ENV_SIGNING_KEY must be in .env (run backend/scripts/generate-virtual-env-signing-key.js)');
const signingKey = crypto.createPrivateKey({ key: Buffer.from(signingB64, 'base64'), format: 'der', type: 'pkcs8' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'venv-decoder-test-'));
const keyHome = path.join(tmp, 'home');
const PASSWORD = 'correct horse 123';

function run(args, { input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [entry, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, VENV_DECODER_HOME: keyHome, VENV_DECODER_PASSWORD: PASSWORD, ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

try {
  let r = run(['decrypt-before-init.txt']);
  assert.equal(r.code, 1);

  r = run(['init'], { env: { VENV_DECODER_PASSWORD: 'short' } });
  assert.equal(r.code, 1);
  assert.match(r.out, /at least 8/);

  r = run(['init']);
  assert.equal(r.code, 0, r.out);
  const publicPem = fs.readFileSync(path.join(keyHome, 'public.pem'), 'utf8');
  assert.ok(r.out.includes(formatFingerprint(fingerprint(publicPem))), 'init prints the fingerprint');
  assert.match(fs.readFileSync(path.join(keyHome, 'private.pem'), 'utf8'), /BEGIN ENCRYPTED PRIVATE KEY/);

  r = run(['init']);
  assert.equal(r.code, 1, 'init refuses to replace an existing key');
  assert.match(r.out, /already exists/);

  r = run(['pubkey']);
  assert.equal(r.code, 0);
  assert.ok(r.out.includes(publicPem.trim()));

  const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(3 * 1024 * 1024)]);
  const text = encryptToText({ zipBuffer: zip, fileName: 'client_env.zip', recipientPublicKey: publicPem, signingPrivateKey: signingKey });

  const inDir = path.join(tmp, 'in');
  fs.mkdirSync(inDir);
  const txt = path.join(inDir, 'client_env.zip.txt');
  fs.writeFileSync(txt, `Email from admin:\r\n\r\n${text}\r\n-- \r\nRegards`);

  r = run([txt]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Signature OK/);
  assert.deepEqual(fs.readFileSync(path.join(inDir, 'client_env.zip')), zip, 'file mode writes the zip next to the .txt');

  r = run([txt]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readFileSync(path.join(inDir, 'client_env (1).zip')), zip, 'never overwrites, picks a new name');

  r = run(['decrypt', txt, '-o', path.join(tmp, 'explicit.zip')]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readFileSync(path.join(tmp, 'explicit.zip')), zip, 'explicit decrypt command works');

  r = run([txt, '--force']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(inDir, 'client_env (2).zip')), '--force overwrites');

  const outFile = path.join(tmp, 'out', 'named.zip');
  r = run(['-', '-o', outFile], { input: text });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readFileSync(outFile), zip, 'stdin mode with -o works');

  r = run([txt, '-o', path.join(tmp, 'x.zip')], { env: { VENV_DECODER_PASSWORD: 'wrong password!' } });
  assert.equal(r.code, 1);
  assert.match(r.out, /Wrong password/);
  assert.ok(!fs.existsSync(path.join(tmp, 'x.zip')));

  const tampered = text.replace('File-Name: client_env.zip', 'File-Name: evil.zip');
  r = run(['-', '-o', path.join(tmp, 'y.zip')], { input: tampered });
  assert.equal(r.code, 1);
  assert.match(r.out, /Signature check failed/);

  const fake = crypto.generateKeyPairSync('ed25519');
  const forged = encryptToText({ zipBuffer: zip, fileName: 'f.zip', recipientPublicKey: publicPem, signingPrivateKey: fake.privateKey });
  r = run(['-', '-o', path.join(tmp, 'z.zip')], { input: forged });
  assert.equal(r.code, 1);
  assert.match(r.out, /unknown key/);

  const someoneElse = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const forOther = encryptToText({ zipBuffer: zip, fileName: 'o.zip', recipientPublicKey: someoneElse.publicKey, signingPrivateKey: signingKey });
  r = run(['-', '-o', path.join(tmp, 'o.zip')], { input: forOther });
  assert.equal(r.code, 1);
  assert.match(r.out, /different recipient/);

  r = run(['-', '-o', path.join(tmp, 'h.zip')], { input: text.slice(0, Math.floor(text.length / 2)) });
  assert.equal(r.code, 1);
  assert.match(r.out, /incomplete/);

  r = run(['-'], { input: 'just some random text' });
  assert.equal(r.code, 1);
  assert.match(r.out, /No Virtual Env text found/);

  const backup = path.join(tmp, 'backup.pem');
  fs.copyFileSync(path.join(keyHome, 'private.pem'), backup);
  fs.rmSync(keyHome, { recursive: true });
  r = run(['import-key', backup]);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(keyHome, 'public.pem'), 'utf8'), publicPem, 'import-key restores the same public key');
  r = run(['-', '-o', path.join(tmp, 'after-import.zip')], { input: text });
  assert.equal(r.code, 0, r.out);

  const plain = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const plainPem = path.join(tmp, 'plain.pem');
  fs.writeFileSync(plainPem, plain.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  r = run(['import-key', plainPem]);
  assert.equal(r.code, 1, 'import-key will not silently replace an existing key');
  r = run(['import-key', plainPem, '--force']);
  assert.equal(r.code, 0, r.out);
  assert.match(fs.readFileSync(path.join(keyHome, 'private.pem'), 'utf8'), /BEGIN ENCRYPTED PRIVATE KEY/, 'unencrypted import gets password-protected');

  r = run(['--bogus']);
  assert.equal(r.code, 1);
  assert.match(r.out, /Unknown option/);

  console.log(`venv-decoder e2e (${path.basename(entry)}): all tests passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
