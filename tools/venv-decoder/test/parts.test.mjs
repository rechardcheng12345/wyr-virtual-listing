import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseV2, signV2 } from '../../../shared/virtualEnvFormat.js';
import { partsTextToBytes, bytesToParts } from '../../../shared/venvText.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../../..');
const bundle = path.resolve(here, '../dist/venv-decoder.js');
const entry = fs.existsSync(bundle) ? bundle : path.resolve(here, '../src/cli.js');

const envText = fs.readFileSync(path.join(projectRoot, '.env'), 'utf8');
const signingB64 = envText.match(/^VIRTUAL_ENV_SIGNING_KEY=(.+)$/m)?.[1]?.trim();
assert.ok(signingB64, 'VIRTUAL_ENV_SIGNING_KEY must be in .env');
const portalKey = crypto.createPrivateKey({ key: Buffer.from(signingB64, 'base64'), format: 'der', type: 'pkcs8' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'venv-parts-test-'));
const senderHome = path.join(tmp, 'sender');
const recipientHome = path.join(tmp, 'recipient');
const PASSWORD = 'recipient pass 1';

function run(args, { home, input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [entry, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, VENV_DECODER_HOME: home, VENV_DECODER_PASSWORD: PASSWORD, ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function portalSigns(partsText) {
  const { bytes } = partsTextToBytes(partsText);
  const signed = signV2(parseV2(Buffer.from(bytes)), portalKey);
  return bytesToParts(signed, { setId: crypto.randomBytes(4).toString('hex'), partChars: 0 })[0];
}

try {
  let r = run(['init'], { home: recipientHome });
  assert.equal(r.code, 0, r.out);
  const recipientPub = path.join(tmp, 'recipient-public.pem');
  fs.copyFileSync(path.join(recipientHome, 'public.pem'), recipientPub);

  const work = path.join(tmp, 'work');
  fs.mkdirSync(work);
  const zipPath = path.join(work, 'image123.zip');
  const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), crypto.randomBytes(135168 - 4)]);
  fs.writeFileSync(zipPath, zip);

  r = run(['encrypt', zipPath], { home: senderHome });
  assert.equal(r.code, 1, 'encrypt needs a recipient when the sender has no key');
  assert.match(r.out, /--to/);

  r = run(['encrypt', zipPath, '--to', recipientPub], { home: senderHome });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 parts, 77,\d{3} characters in total/);
  const partFiles = fs.readdirSync(work).filter((f) => /\.part\dof2\.txt$/.test(f)).sort();
  assert.equal(partFiles.length, 2, `part files written: ${fs.readdirSync(work)}`);
  const partTexts = partFiles.map((f) => fs.readFileSync(path.join(work, f), 'utf8'));
  assert.ok(!partTexts.join('').includes('image123'), 'file name is not visible in the parts');

  r = run(['decrypt', '-', '-o', path.join(tmp, 'unsigned.zip')], { home: recipientHome, input: partTexts.join('\n') });
  assert.equal(r.code, 1, 'unsigned text (not via the portal) is refused');
  assert.match(r.out, /not signed/);

  const fromPortal = portalSigns(`${partTexts[1]}\n${partTexts[0]}`);
  const portalFile = path.join(tmp, 'from-portal.txt');
  fs.writeFileSync(portalFile, fromPortal, 'utf8');

  r = run(['decrypt', portalFile], { home: recipientHome });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Signature OK\. 1 part/);
  assert.deepEqual(fs.readFileSync(path.join(tmp, 'image123.zip')), zip, 'original name restored from inside the encryption');

  const signedParts = bytesToParts(Buffer.from(partsTextToBytes(fromPortal).bytes), { setId: '12345678', partChars: 20000 });
  r = run(['decrypt', '-', '-o', path.join(tmp, 'multi.zip')], { home: recipientHome, input: [...signedParts].reverse().join('\n\nchat\n\n') });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readFileSync(path.join(tmp, 'multi.zip')), zip, 'signed text split into parts, any order');

  r = run(['decrypt', '-', '-o', path.join(tmp, 'missing.zip')], { home: recipientHome, input: signedParts.slice(1).join('\n') });
  assert.equal(r.code, 1);
  assert.match(r.out, /Missing part 1 of 4/);

  const damaged = signedParts[1].replace(/(\r\n)(.)/, (m, nl, ch) => nl + String.fromCharCode(ch.charCodeAt(0) ^ 1));
  r = run(['decrypt', '-', '-o', path.join(tmp, 'damaged.zip')], { home: recipientHome, input: [signedParts[0], damaged, ...signedParts.slice(2)].join('\n') });
  assert.equal(r.code, 1);
  assert.match(r.out, /Part 2\/4 is damaged/);

  const otherHome = path.join(tmp, 'other');
  run(['init'], { home: otherHome });
  r = run(['decrypt', portalFile, '-o', path.join(tmp, 'other.zip')], { home: otherHome });
  assert.equal(r.code, 1);
  assert.match(r.out, /different recipient/);

  r = run(['decrypt', portalFile, '-o', path.join(tmp, 'wrongpw.zip')], { home: recipientHome, env: { VENV_DECODER_PASSWORD: 'wrong password' } });
  assert.equal(r.code, 1);
  assert.match(r.out, /Wrong password/);

  r = run(['encrypt', zipPath, '--to', recipientPub, '--part-chars', '0', '-o', path.join(tmp, 'single')], { home: senderHome });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 part, /);

  fs.writeFileSync(path.join(work, 'notzip.zip'), 'hello');
  r = run(['encrypt', path.join(work, 'notzip.zip'), '--to', recipientPub], { home: senderHome });
  assert.equal(r.code, 1);
  assert.match(r.out, /not a zip/);

  r = run(['decrypt', '-', '-o', path.join(tmp, 'v1check.zip')], { home: recipientHome, input: 'nothing here' });
  assert.equal(r.code, 1);
  assert.match(r.out, /No Virtual Env text found/);

  console.log(`venv-decoder parts (${path.basename(entry)}): all tests passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
