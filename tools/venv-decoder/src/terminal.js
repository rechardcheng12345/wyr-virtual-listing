import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export class CliError extends Error {}

const UTF8_ENV = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
const READ_OPTS = { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, windowsHide: true, env: UTF8_ENV };

function firstWorking(attempts) {
  let lastErr;
  for (const fn of attempts) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export function readClipboard() {
  try {
    switch (process.platform) {
      case 'win32':
        return execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($t) { [Console]::Out.Write($t) }',
          ],
          READ_OPTS
        );
      case 'darwin':
        return execFileSync('pbpaste', [], READ_OPTS);
      default:
        return firstWorking([
          () => execFileSync('wl-paste', ['--no-newline'], READ_OPTS),
          () => execFileSync('xclip', ['-selection', 'clipboard', '-o'], READ_OPTS),
          () => execFileSync('xsel', ['--clipboard', '--output'], READ_OPTS),
        ]);
    }
  } catch {
    throw new CliError('Could not read the clipboard. Save the text to a .txt file and run: node venv-decoder.js decrypt <file.txt>');
  }
}

function writeClipboardWindows(text) {
  const tmp = path.join(os.tmpdir(), `venv-clip-${crypto.randomBytes(6).toString('hex')}.txt`);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Set-Clipboard -Value ([System.IO.File]::ReadAllText('${tmp.replace(/'/g, "''")}', [System.Text.Encoding]::UTF8))`,
      ],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }
    );
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writeClipboard(text) {
  const opts = { input: text, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: UTF8_ENV };
  try {
    switch (process.platform) {
      case 'win32':
        writeClipboardWindows(text);
        return true;
      case 'darwin':
        execFileSync('pbcopy', [], opts);
        return true;
      default:
        firstWorking([
          () => execFileSync('wl-copy', [], opts),
          () => execFileSync('xclip', ['-selection', 'clipboard'], opts),
          () => execFileSync('xsel', ['--clipboard', '--input'], opts),
        ]);
        return true;
    }
  } catch {
    return false;
  }
}

export function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

export function promptHidden(question) {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return Promise.reject(
      new CliError('Cannot ask for the password here. Set the VENV_DECODER_PASSWORD environment variable instead.')
    );
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    let value = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
    };
    const onData = (chunk) => {
      const clean = chunk.replace(/\u001b\[[0-9;]*[A-Za-z~]/g, '');
      for (const ch of clean) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          reject(new CliError('Cancelled.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          process.stdout.write('*');
        }
      }
    };
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

export function waitForEnter(message) {
  if (!process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(message, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase());
    });
  });
}
