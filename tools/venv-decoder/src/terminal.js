import { execFileSync } from 'node:child_process';

export class CliError extends Error {}

const READ_OPTS = { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, windowsHide: true };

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

export function writeClipboard(text) {
  const opts = { input: text, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] };
  try {
    switch (process.platform) {
      case 'win32':
        execFileSync('clip.exe', [], opts);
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
