#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseText,
  verify,
  assertRecipient,
  decrypt,
  fingerprint,
  formatFingerprint,
  sanitizeFileName,
  VirtualEnvError,
} from '../../../shared/virtualEnvFormat.js';
import { loadTrustedKeys } from './trustedKeys.js';
import { CliError, readClipboard, writeClipboard, readStdin, promptHidden } from './terminal.js';

const VERSION = '1.0.0';
const MIN_PASSWORD = 8;
const MAX_ATTEMPTS = 3;

const HELP = `venv-decoder ${VERSION} - turns Virtual Env text back into the original zip.

Usage:
  node venv-decoder.js decrypt                 decrypt the text on the clipboard (saved to Downloads)
  node venv-decoder.js decrypt <file.txt>      decrypt a .txt file (saved next to it)
  node venv-decoder.js decrypt -               read the text from stdin
  node venv-decoder.js init                    create your key (run once), prints the public key to send
  node venv-decoder.js pubkey                  show your public key and fingerprint again
  node venv-decoder.js import-key <file.pem>   use a backed-up private key on this computer

Options:
  -o, --out <path>   where to save the zip (file or folder)
  --force            overwrite existing files / replace an existing key
  -h, --help         show this help
  -v, --version      show the version

Environment:
  VENV_DECODER_HOME      key folder (default: ${path.join('~', '.venv-decoder')})
  VENV_DECODER_PASSWORD  key password, for scripts (otherwise you are asked)
`;

function parseArgs(argv) {
  const opts = { positional: [], out: null, force: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') {
      opts.out = argv[++i];
      if (!opts.out) throw new CliError(`${a} needs a path.`);
    } else if (a === '--force') opts.force = true;
    else if (a === '-h' || a === '--help' || a === '/?') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a.startsWith('-') && a !== '-') throw new CliError(`Unknown option ${a}. Run node venv-decoder.js --help.`);
    else opts.positional.push(a);
  }
  return opts;
}

function home() {
  return process.env.VENV_DECODER_HOME || path.join(os.homedir(), '.venv-decoder');
}

const privatePath = () => path.join(home(), 'private.pem');
const publicPath = () => path.join(home(), 'public.pem');

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function askNewPassword() {
  if (process.env.VENV_DECODER_PASSWORD) {
    if (process.env.VENV_DECODER_PASSWORD.length < MIN_PASSWORD) {
      throw new CliError(`Password must be at least ${MIN_PASSWORD} characters.`);
    }
    return process.env.VENV_DECODER_PASSWORD;
  }
  for (;;) {
    const p1 = await promptHidden(`Choose a password for your key (min ${MIN_PASSWORD} characters): `);
    if (p1.length < MIN_PASSWORD) {
      console.log(`Too short. Use at least ${MIN_PASSWORD} characters.`);
      continue;
    }
    const p2 = await promptHidden('Type it again: ');
    if (p1 !== p2) {
      console.log('Passwords did not match. Try again.');
      continue;
    }
    return p1;
  }
}

function isBadPassphrase(err) {
  return /bad decrypt|passphrase|ERR_OSSL|decrypt/i.test(`${err.code} ${err.message}`);
}

async function unlockPrivateKey(pem) {
  if (process.env.VENV_DECODER_PASSWORD) {
    try {
      return crypto.createPrivateKey({ key: pem, passphrase: process.env.VENV_DECODER_PASSWORD });
    } catch (err) {
      if (isBadPassphrase(err)) throw new CliError('Wrong password for your private key (VENV_DECODER_PASSWORD).');
      throw err;
    }
  }
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const pw = await promptHidden('Password for your key: ');
    try {
      return crypto.createPrivateKey({ key: pem, passphrase: pw });
    } catch (err) {
      if (!isBadPassphrase(err)) throw err;
      console.log(attempt < MAX_ATTEMPTS ? 'Wrong password. Try again.' : 'Wrong password.');
    }
  }
  throw new CliError('Wrong password for your private key.');
}

function writeKeyFiles(privatePem, publicPem) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(privatePath(), privatePem, { mode: 0o600 });
  fs.writeFileSync(publicPath(), publicPem);
}

function showPublicKey(publicPem) {
  const fp = fingerprint(publicPem);
  console.log('');
  console.log('Your public key (send this whole block to the Virtual Env admin):');
  console.log('');
  console.log(publicPem.trim());
  console.log('');
  console.log(`Fingerprint: ${formatFingerprint(fp)}`);
  console.log('Read the first few groups to the admin so they can confirm it is your key.');
  if (process.stdout.isTTY && writeClipboard(publicPem)) console.log('(The public key has also been copied to your clipboard.)');
}

function requireKey() {
  if (!fs.existsSync(privatePath())) {
    throw new CliError(`No key found in ${home()}. Run "node venv-decoder.js init" first (or "node venv-decoder.js import-key <file>").`);
  }
}

async function cmdInit(opts) {
  if (fs.existsSync(privatePath()) && !opts.force) {
    throw new CliError(
      `A key already exists at ${privatePath()}.\n` +
        'Replacing it means text made for the old key can no longer be opened. Use --force if you are sure.'
    );
  }
  const password = await askNewPassword();
  console.log('Creating your key...');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: password },
  });
  writeKeyFiles(privateKey, publicKey);
  console.log(`Saved your key in ${home()}`);
  console.log(`Back up ${privatePath()} (it is password-protected). If it is lost, files made for it cannot be opened.`);
  showPublicKey(publicKey);
}

function cmdPubkey() {
  requireKey();
  if (!fs.existsSync(publicPath())) {
    throw new CliError(`Public key file missing. Run "node venv-decoder.js import-key ${privatePath()}" to recreate it.`);
  }
  showPublicKey(fs.readFileSync(publicPath(), 'utf8'));
}

async function cmdImportKey(opts) {
  const src = opts.positional[1];
  if (!src) throw new CliError('Usage: node venv-decoder.js import-key <file.pem>');
  if (fs.existsSync(privatePath()) && !opts.force) {
    throw new CliError(`A key already exists at ${privatePath()}. Use --force to replace it.`);
  }
  const pem = fs.readFileSync(src, 'utf8');
  const encrypted = /ENCRYPTED PRIVATE KEY/.test(pem);
  let key;
  let outPem;
  if (encrypted) {
    key = await unlockPrivateKey(pem);
    outPem = pem;
  } else {
    try {
      key = crypto.createPrivateKey(pem);
    } catch {
      throw new CliError('That file is not a private key.');
    }
    console.log('This key has no password. Choose one to protect it on this computer.');
    const password = await askNewPassword();
    outPem = key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: password });
  }
  if (key.asymmetricKeyType !== 'rsa') throw new CliError('That file is not an RSA private key.');
  const publicPem = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
  writeKeyFiles(outPem, publicPem);
  console.log(`Imported key into ${home()}`);
  console.log(`Fingerprint: ${formatFingerprint(fingerprint(publicPem))}`);
}

function defaultOutDir(source) {
  if (source.kind === 'file') return path.dirname(path.resolve(source.path));
  const downloads = path.join(os.homedir(), 'Downloads');
  return fs.existsSync(downloads) ? downloads : process.cwd();
}

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const { dir, name, ext } = path.parse(target);
  for (let i = 1; ; i++) {
    const candidate = path.join(dir, `${name} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function resolveOutput(opts, source, fileName) {
  let target;
  if (opts.out) {
    const out = path.resolve(opts.out);
    const isDir = (fs.existsSync(out) && fs.statSync(out).isDirectory()) || /[\\/]$/.test(opts.out);
    target = isDir ? path.join(out, fileName) : out;
  } else {
    target = path.join(defaultOutDir(source), sanitizeFileName(fileName));
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return opts.force ? target : uniquePath(target);
}

async function readSource(opts) {
  const arg = opts.positional[0];
  if (arg === '-') {
    return { kind: 'stdin', text: await readStdin() };
  }
  if (arg) {
    if (!fs.existsSync(arg)) throw new CliError(`File not found: ${arg}`);
    return { kind: 'file', path: arg, text: fs.readFileSync(arg, 'utf8') };
  }
  console.log('Reading the clipboard...');
  return { kind: 'clipboard', text: readClipboard() };
}

async function cmdDecrypt(opts) {
  requireKey();
  const source = await readSource(opts);
  if (!source.text || !source.text.trim()) {
    throw new CliError(
      source.kind === 'clipboard'
        ? 'The clipboard is empty. Copy the Virtual Env text first, then run it again.'
        : 'The input is empty.'
    );
  }
  if (source.kind === 'clipboard') console.log(`Read ${mb(Buffer.byteLength(source.text))} from the clipboard.`);

  let parsed;
  try {
    parsed = verify(parseText(source.text), loadTrustedKeys());
  } catch (err) {
    if (err instanceof VirtualEnvError && err.code === 'NOT_FOUND' && source.kind === 'clipboard') {
      throw new CliError('No Virtual Env text found on the clipboard. Copy the whole block, from BEGIN to END.');
    }
    throw err;
  }
  console.log(`Signature OK. File: ${parsed.fileName} (${mb(parsed.fileSize)}), created ${parsed.headers.Created}`);

  if (fs.existsSync(publicPath())) assertRecipient(parsed, fs.readFileSync(publicPath(), 'utf8'));

  const privateKey = await unlockPrivateKey(fs.readFileSync(privatePath(), 'utf8'));
  assertRecipient(parsed, crypto.createPublicKey(privateKey));

  const zip = decrypt(parsed, privateKey);
  const target = resolveOutput(opts, source, parsed.fileName);
  const tmp = `${target}.part`;
  fs.writeFileSync(tmp, zip);
  fs.renameSync(tmp, target);
  console.log(`OK: ${target} (${mb(zip.length)})`);
}

async function main() {
  let code = 0;
  try {
    const opts = parseArgs(process.argv.slice(2));
    const cmd = opts.positional[0];
    if (opts.help) console.log(HELP);
    else if (opts.version) console.log(VERSION);
    else if (cmd === 'init') await cmdInit(opts);
    else if (cmd === 'pubkey') cmdPubkey();
    else if (cmd === 'import-key') await cmdImportKey(opts);
    else if (cmd === 'help') console.log(HELP);
    else if (cmd === 'decrypt') await cmdDecrypt({ ...opts, positional: opts.positional.slice(1) });
    else await cmdDecrypt(opts);
  } catch (err) {
    code = 1;
    if (err instanceof CliError || err instanceof VirtualEnvError) console.error(`Error: ${err.message}`);
    else console.error(`Unexpected error: ${err?.stack || err}`);
  }
  process.exit(code);
}

main();
