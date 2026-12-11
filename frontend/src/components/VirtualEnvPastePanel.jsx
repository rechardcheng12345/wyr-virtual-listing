import { useRef, useState } from 'react';
import axios from 'axios';
import { formatFingerprint } from './VirtualEnvRecipientsModal';
import { hasParts, findParts, collectParts, missingParts, assembleSet } from '../../../shared/venvText.js';

const MB = 1024 * 1024;
const BEGIN = '-----BEGIN VIRTUAL ENV-----';
const END = '-----END VIRTUAL ENV-----';

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < MB) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / MB).toFixed(1)} MB`;
}

function headerValue(header, name) {
  return header.match(new RegExp(`^\\s*${name}\\s*:\\s*(.*?)\\s*$`, 'm'))?.[1] ?? null;
}

function analyzeV1(text, recipients, maxMb) {
  const size = new Blob([text]).size;
  const start = text.indexOf(BEGIN);
  if (start === -1) return { size, error: 'No Virtual Env text found. Copy the whole block, from BEGIN to END.' };
  const end = text.indexOf(END, start);
  if (end === -1) return { size, error: 'The text is incomplete (the END line is missing). Copy it again.' };

  const inner = text.slice(start + BEGIN.length, end).replace(/\r\n?/g, '\n');
  const header = inner.slice(0, Math.max(0, inner.search(/\n[ \t]*\n/)));
  let fileName = headerValue(header, 'File-Name');
  try {
    fileName = fileName && decodeURIComponent(fileName);
  } catch {
    /* keep raw */
  }
  const fileSize = Number(headerValue(header, 'File-Size'));
  const recipientFp = headerValue(header, 'Recipient');
  const recipient = recipients.find((r) => r.fingerprint === recipientFp);
  const info = {
    kind: 'v1',
    size,
    fileName,
    fileSize,
    recipientFp,
    recipientName: recipient ? recipient.name : 'Unregistered recipient',
  };
  if (!fileName || !Number.isFinite(fileSize) || !recipientFp) {
    return { ...info, error: 'The text is damaged (header incomplete). Copy it again.' };
  }
  if (fileSize > maxMb * MB) return { ...info, error: `The zip inside is larger than ${maxMb} MB.` };
  return info;
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function analyzeV2(bytes, recipients, maxMb) {
  if (bytes.length < 14 || bytes[0] !== 0x56 || bytes[1] !== 0x45 || bytes[2] !== 2) {
    return { kind: 'v2', size: bytes.length, error: 'This is not Virtual Env data (or it is damaged).' };
  }
  const prefix = toHex(bytes.subarray(4, 12));
  const recipient = recipients.find((r) => r.fingerprint.startsWith(prefix));
  const info = {
    kind: 'v2',
    size: bytes.length,
    recipientFp: prefix,
    recipientName: recipient ? recipient.name : 'Unregistered recipient',
  };
  if (bytes.length > maxMb * MB + 64 * 1024) return { ...info, error: `The zip inside is larger than ${maxMb} MB.` };
  return info;
}

export default function VirtualEnvPastePanel({ recipients, maxMb, onSaved, showToast }) {
  const textRef = useRef('');
  const bytesRef = useRef(null);
  const setsRef = useRef(new Map());
  const fileRef = useRef(null);
  const [info, setInfo] = useState(null);
  const [parts, setParts] = useState(null);
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');

  const maxTextChars = Math.ceil(maxMb * MB * 1.4);

  const resetData = () => {
    textRef.current = '';
    bytesRef.current = null;
    setsRef.current = new Map();
    setInfo(null);
    setParts(null);
  };

  const clearClipboard = () => {
    navigator.clipboard?.writeText(' ').catch(() => {});
  };

  const acceptParts = (text, fromClipboard) => {
    const found = findParts(text);
    const incoming = new Set(found.map((p) => p.setId));
    if (incoming.size > 1) throw new Error('The text contains parts from more than one file. Paste one file at a time.');
    const [setId] = incoming;
    let sets = setsRef.current;
    if (sets.size && !sets.has(setId)) {
      sets = new Map();
      showToast?.('Parts from a different file: started over with the new file.', 'error');
    }
    textRef.current = '';
    setsRef.current = collectParts(found, sets);
    const set = setsRef.current.get(setId);
    const missing = missingParts(set);
    setParts({ setId, total: set.total, received: set.total - missing.length, missing });
    if (fromClipboard) clearClipboard();
    if (missing.length) {
      bytesRef.current = null;
      setInfo(null);
      return;
    }
    const bytes = assembleSet(set);
    bytesRef.current = bytes;
    setInfo(analyzeV2(bytes, recipients, maxMb));
  };

  const accept = (text, fromClipboard) => {
    setError('');
    if (!text || !text.trim()) {
      setError('Nothing to paste: the clipboard is empty.');
      return;
    }
    if (/PRIVATE KEY-----/.test(text)) {
      setError('This looks like a private key. Never paste private keys anywhere.');
      return;
    }
    if (text.length > maxTextChars) {
      setError(`The text is too large (the zip inside may be at most ${maxMb} MB).`);
      return;
    }
    try {
      if (hasParts(text)) {
        acceptParts(text, fromClipboard);
        return;
      }
      setsRef.current = new Map();
      setParts(null);
      bytesRef.current = null;
      textRef.current = text;
      setInfo(analyzeV1(text, recipients, maxMb));
      if (fromClipboard) clearClipboard();
    } catch (err) {
      setError(err.message || 'The text could not be read.');
    }
  };

  const handlePasteEvent = (e) => {
    e.preventDefault();
    accept(e.clipboardData.getData('text/plain'), true);
  };

  const handlePasteButton = async () => {
    try {
      accept(await navigator.clipboard.readText(), true);
    } catch {
      setError('The browser blocked reading the clipboard. Click the box below and press Ctrl+V (⌘V on Mac) instead.');
    }
  };

  const handleFiles = async (fileList) => {
    for (const file of Array.from(fileList || [])) {
      if (file.size > maxTextChars * 3) {
        setError(`${file.name} is too large (the zip inside may be at most ${maxMb} MB).`);
        return;
      }
      accept(await file.text(), false);
    }
  };

  const clear = () => {
    resetData();
    setError('');
    setProgress(0);
  };

  const ready = info && !info.error && (bytesRef.current || textRef.current);

  const handleSave = async () => {
    if (!ready) return;
    setSaving(true);
    setError('');
    setProgress(0);
    try {
      const isV2 = !!bytesRef.current;
      await axios.post('/api/virtual-env/paste', isV2 ? bytesRef.current : textRef.current, {
        headers: { 'Content-Type': isV2 ? 'application/octet-stream' : 'text/plain' },
        params: { remark },
        transformRequest: [(d) => d],
        onUploadProgress: (e) => e.total && setProgress(Math.round((e.loaded / e.total) * 100)),
      });
      onSaved();
      showToast?.('Saved. The portal signed it; the recipient can now Copy it.');
      clear();
      setRemark('');
    } catch (err) {
      setError(err.response?.data?.error ?? 'Failed to save the text.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="table-wrapper" style={{ padding: 20, marginBottom: 20 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <p className="muted-text" style={{ margin: 0 }}>
          Paste encrypted text made with <code>node venv-decoder.js encrypt</code>. If it has several parts, paste them one
          after another, in any order. The portal never sees the original zip. Max {maxMb} MB zip inside.
        </p>

        {error && (
          <div style={{ color: '#ef4444', fontSize: '0.85rem', background: '#fef2f2', padding: '8px 12px', borderRadius: 8 }}>
            {error}
          </div>
        )}

        <textarea
          value=""
          onChange={() => {}}
          onPaste={handlePasteEvent}
          disabled={saving}
          rows={3}
          placeholder={
            parts && parts.missing.length
              ? `Paste the next part here (Ctrl+V / ⌘V). Still missing: ${parts.missing.join(', ')} of ${parts.total}.`
              : 'Click here and press Ctrl+V (⌘V on Mac) to paste the encrypted text.\nThe text is not displayed, so large pastes stay fast.'
          }
          style={{ fontFamily: 'monospace', fontSize: '0.85rem', resize: 'none', cursor: 'text' }}
        />

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary" onClick={handlePasteButton} disabled={saving}>
            Paste from clipboard
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => fileRef.current?.click()} disabled={saving}>
            Choose .txt file(s)
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".txt,text/plain"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              handleFiles(e.target.files);
              e.target.value = '';
            }}
          />
          {(info || parts) && (
            <button type="button" className="btn btn-secondary" onClick={clear} disabled={saving}>
              Clear
            </button>
          )}
        </div>

        {parts && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: '0.85rem' }}>
            <span style={{ color: '#334155' }}>
              Parts {parts.received}/{parts.total}:
            </span>
            {Array.from({ length: parts.total }, (_, i) => i + 1).map((n) => {
              const got = !parts.missing.includes(n);
              return (
                <span
                  key={n}
                  className="status-pill"
                  style={{ background: got ? '#dcfce7' : '#f1f5f9', color: got ? '#166534' : '#64748b' }}
                >
                  {got ? '✓' : '…'} {n}
                </span>
              );
            })}
          </div>
        )}

        {info && (
          <div
            style={{
              fontSize: '0.85rem',
              padding: '10px 12px',
              borderRadius: 8,
              background: info.error ? '#fffbeb' : '#f0fdf4',
              color: info.error ? '#b45309' : '#15803d',
            }}
          >
            {info.error
              ? `⚠ ${info.error}`
              : info.kind === 'v2'
              ? '✓ All parts received. The portal signs it when you save.'
              : '✓ Looks like valid Virtual Env text. The server checks the signature when you save.'}
            <div style={{ color: '#334155', marginTop: 6 }}>
              {info.kind === 'v2' ? `${formatBytes(info.size)} encrypted (file name and size are hidden)` : `Received ${formatBytes(info.size)} of text`}
              {info.fileName && (
                <>
                  {' '}· zip inside: <strong>{info.fileName}</strong> ({formatBytes(info.fileSize)})
                </>
              )}
              {info.recipientFp && (
                <>
                  {' '}· for <strong>{info.recipientName}</strong>{' '}
                  <span style={{ fontFamily: 'monospace' }}>({formatFingerprint(info.recipientFp, 2)})</span>
                </>
              )}
            </div>
          </div>
        )}

        <div className="form-group">
          <label>Remark / label</label>
          <input
            value={remark}
            onChange={(e) => setRemark(e.target.value)}
            placeholder="Shown in the list (the real file name is hidden)"
            maxLength={500}
            disabled={saving}
          />
        </div>

        {saving && progress > 0 && (
          <div className="progress-wrapper" style={{ marginTop: 0 }}>
            <div className="progress-label">
              <span>Saving</span>
              <span>{progress < 100 ? `${progress}%` : 'Signing…'}</span>
            </div>
            <div className="progress-bar-track">
              <div className="progress-bar-fill" style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}

        <div>
          <button className="btn btn-primary" onClick={handleSave} disabled={saving || !ready}>
            {saving ? 'Saving…' : 'Save pasted text'}
          </button>
        </div>
      </div>
    </div>
  );
}
