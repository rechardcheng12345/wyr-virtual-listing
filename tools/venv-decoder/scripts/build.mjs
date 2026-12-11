import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitPublicKeys } from '../src/trustedKeys.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const trustedPem = fs.readFileSync(path.join(root, 'src/trusted-keys.pem'), 'utf8');
if (splitPublicKeys(trustedPem).length === 0) {
  console.error('src/trusted-keys.pem has no PUBLIC KEY blocks. Run: node backend/scripts/generate-virtual-env-signing-key.js');
  process.exit(1);
}

await build({
  entryPoints: [path.join(root, 'src/cli.js')],
  outfile: path.join(root, 'dist/venv-decoder.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  legalComments: 'none',
  define: { __TRUSTED_KEYS_PEM__: JSON.stringify(trustedPem) },
  logOverride: { 'empty-import-meta': 'silent' },
  logLevel: 'info',
});

fs.writeFileSync(path.join(root, 'dist/package.json'), '{ "type": "commonjs" }\n');
