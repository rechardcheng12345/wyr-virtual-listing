import express, { Router } from 'express';
import crypto from 'node:crypto';
import multer from 'multer';
import pool from '../db/connection.js';
import { uploadToS3, deleteFromS3, getObjectStream, getPresignedDownloadUrl } from '../services/s3.js';
import { getSigningKey } from '../services/virtualEnvKeys.js';
import {
  encryptToText,
  assertRecipientPublicKey,
  fingerprint,
  isZip,
  sanitizeFileName,
  parseText,
  verify,
  toText,
  parseV2,
  signV2,
  VirtualEnvError,
} from '../../../shared/virtualEnvFormat.js';
import { bytesToParts } from '../../../shared/venvText.js';

const LARGE_COPY_MB = 15;
const router = Router();

const maxMb = () => Number(process.env.VIRTUAL_ENV_MAX_MB) || 50;

const FILE_COLUMNS = `id, original_name, size_bytes, sha256, text_size_bytes, recipient_id, recipient_name,
  recipient_fingerprint, key_id, remark, uploaded_by, source, created_date`;

function parseId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function receiveZip(req, res) {
  const handler = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxMb() * 1024 * 1024, files: 1, fields: 10 },
  }).single('file');
  return new Promise((resolve) => {
    handler(req, res, (err) => {
      if (!err) return resolve(true);
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `File is larger than ${maxMb()} MB.` });
      } else {
        res.status(400).json({ error: err.message || 'Upload failed' });
      }
      resolve(false);
    });
  });
}

function receiveText(req, res) {
  const limit = Math.ceil(maxMb() * 1024 * 1024 * 1.4) + 64 * 1024;
  const parse = express.text({ type: () => true, limit });
  return new Promise((resolve) => {
    parse(req, res, (err) => {
      if (!err) return resolve(true);
      if (err.type === 'entity.too.large') {
        res.status(413).json({ error: `Text is too large (the zip inside may be at most ${maxMb()} MB).` });
      } else {
        res.status(400).json({ error: 'Could not read the pasted text.' });
      }
      resolve(false);
    });
  });
}

function receiveRaw(req, res) {
  const limit = maxMb() * 1024 * 1024 + 128 * 1024;
  const parse = express.raw({ type: () => true, limit });
  return new Promise((resolve) => {
    parse(req, res, (err) => {
      if (!err) return resolve(true);
      if (err.type === 'entity.too.large') {
        res.status(413).json({ error: `Data is too large (the zip inside may be at most ${maxMb()} MB).` });
      } else {
        res.status(400).json({ error: 'Could not read the pasted data.' });
      }
      resolve(false);
    });
  });
}

async function pasteV2(req, res, signing) {
  if (!(await receiveRaw(req, res))) return;
  let s3Key = null;
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const parsed = parseV2(raw);
    if (parsed.encryptedSize > maxMb() * 1024 * 1024 + 64 * 1024) {
      return res.status(413).json({ error: `The zip inside is larger than ${maxMb()} MB.` });
    }
    const signedBytes = signV2(parsed, signing.key);
    const setId = crypto.randomBytes(4).toString('hex');
    const text = bytesToParts(signedBytes, { setId, partChars: 0 })[0];
    const textBuffer = Buffer.from(text, 'utf8');

    const [recipients] = await pool.execute(
      'SELECT id, name, fingerprint FROM virtual_env_recipients WHERE fingerprint LIKE ?',
      [`${parsed.recipient}%`]
    );
    const recipient = recipients[0];
    const remark = String(req.query.remark ?? '').trim().slice(0, 500) || null;

    s3Key = `virtual-env/${crypto.randomUUID()}.txt`;
    await uploadToS3(s3Key, textBuffer, 'text/plain; charset=utf-8');

    await pool.execute(
      `INSERT INTO virtual_env_files
         (original_name, size_bytes, sha256, text_s3_key, text_size_bytes, recipient_id, recipient_name,
          recipient_fingerprint, key_id, remark, uploaded_by, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paste')`,
      [
        `venv-${setId}`,
        parsed.encryptedSize,
        crypto.createHash('sha256').update(signedBytes).digest('hex'),
        s3Key,
        textBuffer.length,
        recipient?.id ?? null,
        recipient?.name ?? 'Unregistered recipient',
        recipient?.fingerprint ?? parsed.recipient.padEnd(64, '0'),
        signing.id,
        remark,
        req.user.username,
      ]
    );
    s3Key = null;

    res.status(204).end();
  } catch (err) {
    if (s3Key) deleteFromS3(s3Key).catch((e) => console.error(e));
    if (err instanceof VirtualEnvError) return res.status(400).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Failed to store the pasted text' });
  }
}

async function deleteFiles(ids) {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await pool.query(`SELECT id, text_s3_key FROM virtual_env_files WHERE id IN (${placeholders})`, ids);
  for (const row of rows) {
    try {
      await deleteFromS3(row.text_s3_key);
    } catch (err) {
      console.error(`virtual-env: failed to delete S3 object ${row.text_s3_key}`, err);
    }
  }
  if (rows.length === 0) return 0;
  const [result] = await pool.query(
    `DELETE FROM virtual_env_files WHERE id IN (${rows.map(() => '?').join(',')})`,
    rows.map((r) => r.id)
  );
  return result.affectedRows;
}

router.get('/config', (_req, res) => {
  let signingKeyId = null;
  try {
    signingKeyId = getSigningKey()?.id ?? null;
  } catch (err) {
    console.error(err);
  }
  res.json({ maxMb: maxMb(), largeCopyMb: LARGE_COPY_MB, signingKeyId });
});

router.get('/recipients', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT r.id, r.name, r.fingerprint, r.public_key, r.created_by, r.created_date, COUNT(f.id) AS file_count
         FROM virtual_env_recipients r
         LEFT JOIN virtual_env_files f ON f.recipient_id = r.id
        GROUP BY r.id, r.name, r.fingerprint, r.public_key, r.created_by, r.created_date
        ORDER BY r.name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load recipients' });
  }
});

router.post('/recipients', async (req, res) => {
  try {
    const name = String(req.body?.name ?? '').trim();
    const publicKeyText = String(req.body?.public_key ?? '').trim();
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    if (name.length > 100) return res.status(400).json({ error: 'Name must be 100 characters or less.' });
    if (!publicKeyText) return res.status(400).json({ error: 'Public key is required.' });

    const key = assertRecipientPublicKey(publicKeyText);
    const pem = key.export({ type: 'spki', format: 'pem' });
    const fp = fingerprint(key);

    const [existing] = await pool.execute('SELECT name FROM virtual_env_recipients WHERE fingerprint = ?', [fp]);
    if (existing.length) {
      return res.status(409).json({ error: `This key is already registered as "${existing[0].name}".` });
    }

    const [result] = await pool.execute(
      'INSERT INTO virtual_env_recipients (name, public_key, fingerprint, created_by) VALUES (?, ?, ?, ?)',
      [name, pem, fp, req.user.username]
    );
    const [rows] = await pool.execute(
      'SELECT id, name, fingerprint, public_key, created_by, created_date, 0 AS file_count FROM virtual_env_recipients WHERE id = ?',
      [result.insertId]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err instanceof VirtualEnvError) return res.status(400).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Failed to add recipient' });
  }
});

router.delete('/recipients/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  try {
    const [result] = await pool.execute('DELETE FROM virtual_env_recipients WHERE id = ?', [id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Recipient not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete recipient' });
  }
});

router.get('/', async (req, res) => {
  try {
    const search = String(req.query.search ?? '').trim();
    const like = `%${search}%`;
    const [rows] = search
      ? await pool.execute(
          `SELECT ${FILE_COLUMNS} FROM virtual_env_files
            WHERE original_name LIKE ? OR remark LIKE ? OR recipient_name LIKE ? OR uploaded_by LIKE ?
            ORDER BY created_date DESC, id DESC`,
          [like, like, like, like]
        )
      : await pool.query(`SELECT ${FILE_COLUMNS} FROM virtual_env_files ORDER BY created_date DESC, id DESC`);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load files' });
  }
});

router.post('/', async (req, res) => {
  let signing;
  try {
    signing = getSigningKey();
  } catch (err) {
    console.error(err);
  }
  if (!signing) {
    return res.status(500).json({ error: 'Virtual Env signing key is not configured (VIRTUAL_ENV_SIGNING_KEY).' });
  }

  if (!(await receiveZip(req, res))) return;

  let s3Key = null;
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No file uploaded.' });

    const originalName = sanitizeFileName(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    if (!/\.zip$/i.test(originalName) || !isZip(file.buffer)) {
      return res.status(400).json({ error: `${originalName} is not a zip file.` });
    }

    const recipientId = parseId(req.body.recipient_id);
    if (!recipientId) return res.status(400).json({ error: 'Choose a recipient.' });
    const [recipients] = await pool.execute(
      'SELECT id, name, public_key, fingerprint FROM virtual_env_recipients WHERE id = ?',
      [recipientId]
    );
    if (recipients.length === 0) return res.status(400).json({ error: 'Recipient not found.' });
    const recipient = recipients[0];

    const remark = String(req.body.remark ?? '').trim().slice(0, 500) || null;

    const text = encryptToText({
      zipBuffer: file.buffer,
      fileName: originalName,
      recipientPublicKey: recipient.public_key,
      signingPrivateKey: signing.key,
    });
    const textBuffer = Buffer.from(text, 'utf8');
    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

    s3Key = `virtual-env/${crypto.randomUUID()}.txt`;
    await uploadToS3(s3Key, textBuffer, 'text/plain; charset=utf-8');

    const [result] = await pool.execute(
      `INSERT INTO virtual_env_files
         (original_name, size_bytes, sha256, text_s3_key, text_size_bytes, recipient_id, recipient_name,
          recipient_fingerprint, key_id, remark, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        originalName,
        file.size,
        sha256,
        s3Key,
        textBuffer.length,
        recipient.id,
        recipient.name,
        recipient.fingerprint,
        signing.id,
        remark,
        req.user.username,
      ]
    );
    s3Key = null;

    const [rows] = await pool.execute(`SELECT ${FILE_COLUMNS} FROM virtual_env_files WHERE id = ?`, [result.insertId]);
    res.status(201).json(rows[0]);
  } catch (err) {
    if (s3Key) deleteFromS3(s3Key).catch((e) => console.error(e));
    if (err instanceof VirtualEnvError) return res.status(400).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Failed to encrypt and store the file' });
  }
});

router.post('/paste', async (req, res) => {
  let signing;
  try {
    signing = getSigningKey();
  } catch (err) {
    console.error(err);
  }
  if (!signing) {
    return res.status(500).json({ error: 'Virtual Env signing key is not configured (VIRTUAL_ENV_SIGNING_KEY).' });
  }

  if ((req.get('content-type') || '').startsWith('application/octet-stream')) return pasteV2(req, res, signing);

  if (!(await receiveText(req, res))) return;

  let s3Key = null;
  try {
    const raw = typeof req.body === 'string' ? req.body : '';
    if (/PRIVATE KEY-----/.test(raw)) {
      return res.status(400).json({ error: 'This looks like a private key. Never paste private keys anywhere.' });
    }
    const parsed = verify(parseText(raw), [crypto.createPublicKey(signing.key)]);
    if (!Number.isFinite(parsed.fileSize) || parsed.fileSize < 0) {
      return res.status(400).json({ error: 'Text is damaged (invalid File-Size).' });
    }
    if (parsed.fileSize > maxMb() * 1024 * 1024) {
      return res.status(413).json({ error: `The zip inside is larger than ${maxMb()} MB.` });
    }

    const text = toText(parsed);
    const textBuffer = Buffer.from(text, 'utf8');
    const [recipients] = await pool.execute('SELECT id, name FROM virtual_env_recipients WHERE fingerprint = ?', [
      parsed.recipient,
    ]);
    const recipient = recipients[0];
    const remark = String(req.query.remark ?? '').trim().slice(0, 500) || null;

    s3Key = `virtual-env/${crypto.randomUUID()}.txt`;
    await uploadToS3(s3Key, textBuffer, 'text/plain; charset=utf-8');

    await pool.execute(
      `INSERT INTO virtual_env_files
         (original_name, size_bytes, sha256, text_s3_key, text_size_bytes, recipient_id, recipient_name,
          recipient_fingerprint, key_id, remark, uploaded_by, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paste')`,
      [
        parsed.fileName,
        parsed.fileSize,
        parsed.headers.SHA256,
        s3Key,
        textBuffer.length,
        recipient?.id ?? null,
        recipient?.name ?? 'Unregistered recipient',
        parsed.recipient,
        parsed.keyId,
        remark,
        req.user.username,
      ]
    );
    s3Key = null;

    res.status(204).end();
  } catch (err) {
    if (s3Key) deleteFromS3(s3Key).catch((e) => console.error(e));
    if (err instanceof VirtualEnvError) return res.status(400).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Failed to store the pasted text' });
  }
});

async function findFile(req, res) {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid id' });
    return null;
  }
  const [rows] = await pool.execute('SELECT id, original_name, text_s3_key, text_size_bytes FROM virtual_env_files WHERE id = ?', [id]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'File not found' });
    return null;
  }
  return rows[0];
}

router.get('/:id/text', async (req, res) => {
  try {
    const row = await findFile(req, res);
    if (!row) return;
    const body = await getObjectStream(row.text_s3_key);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', row.text_size_bytes);
    res.setHeader('Cache-Control', 'no-store');
    body.on('error', (err) => {
      console.error(err);
      res.destroy(err);
    });
    body.pipe(res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to load the text' });
  }
});

router.get('/:id/download-url', async (req, res) => {
  try {
    const row = await findFile(req, res);
    if (!row) return;
    const url = await getPresignedDownloadUrl(row.text_s3_key, `${row.original_name}.txt`, 300);
    res.json({ url });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create download link' });
  }
});

router.put('/:id/remark', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  try {
    const remark = String(req.body?.remark ?? '').trim().slice(0, 500) || null;
    const [result] = await pool.execute('UPDATE virtual_env_files SET remark = ? WHERE id = ?', [remark, id]);
    if (result.affectedRows === 0) return res.status(404).json({ error: 'File not found' });
    res.json({ success: true, remark });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update remark' });
  }
});

router.post('/bulk-delete', async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(parseId).filter(Boolean))] : [];
  if (ids.length === 0) return res.status(400).json({ error: 'No files selected.' });
  if (ids.length > 500) return res.status(400).json({ error: 'Too many files selected.' });
  try {
    const deleted = await deleteFiles(ids);
    res.json({ success: true, deleted });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete files' });
  }
});

router.delete('/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  try {
    const deleted = await deleteFiles([id]);
    if (deleted === 0) return res.status(404).json({ error: 'File not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete file' });
  }
});

export default router;
