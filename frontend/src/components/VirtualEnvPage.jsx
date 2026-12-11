import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import ConfirmModal from './ConfirmModal';
import VirtualEnvRecipientsModal, { formatFingerprint } from './VirtualEnvRecipientsModal';
import VirtualEnvPastePanel from './VirtualEnvPastePanel';
import { formatSingaporeDateTime } from '../utils/dateTime';

const MB = 1024 * 1024;

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < MB) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / MB).toFixed(1)} MB`;
}

let queueSeq = 0;

export default function VirtualEnvPage({ showToast: showToastProp }) {
  const toastRef = useRef(showToastProp);
  toastRef.current = showToastProp;
  const showToast = useCallback((...args) => toastRef.current?.(...args), []);

  const [config, setConfig] = useState({ maxMb: 50, largeCopyMb: 15, signingKeyId: null });
  const [recipients, setRecipients] = useState([]);
  const [showRecipients, setShowRecipients] = useState(false);
  const [tab, setTab] = useState('upload');

  const [files, setFiles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState(new Set());

  const [recipientId, setRecipientId] = useState('');
  const [remark, setRemark] = useState('');
  const [queue, setQueue] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef(null);

  const [busyId, setBusyId] = useState(null);
  const [editing, setEditing] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const fetchRecipients = useCallback(async () => {
    try {
      const { data } = await axios.get('/api/virtual-env/recipients');
      setRecipients(data);
      setRecipientId((prev) => (prev && data.some((r) => String(r.id) === String(prev)) ? prev : data.length === 1 ? String(data[0].id) : ''));
    } catch {
      showToast?.('Failed to load recipients.', 'error');
    }
  }, [showToast]);

  const fetchFiles = useCallback(async () => {
    setLoading(true);
    setListError('');
    try {
      const { data } = await axios.get('/api/virtual-env');
      setFiles(data);
    } catch {
      setListError('Failed to load files.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    axios.get('/api/virtual-env/config').then(({ data }) => setConfig(data)).catch(() => {});
    fetchRecipients();
    fetchFiles();
  }, [fetchRecipients, fetchFiles]);

  const tabFiles = useMemo(() => files.filter((f) => (f.source || 'upload') === tab), [files, tab]);

  const filteredFiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return tabFiles;
    return tabFiles.filter((f) =>
      [f.original_name, f.remark, f.recipient_name, f.uploaded_by].some((v) => (v || '').toLowerCase().includes(q))
    );
  }, [tabFiles, search]);

  const switchTab = (next) => {
    setTab(next);
    setSelectedIds(new Set());
    setEditing(null);
  };

  const visibleIds = filteredFiles.map((f) => f.id);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));

  const toggleSelect = (id) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const toggleAll = () =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) visibleIds.forEach((id) => next.delete(id));
      else visibleIds.forEach((id) => next.add(id));
      return next;
    });

  const updateItem = (key, patch) => setQueue((q) => q.map((it) => (it.key === key ? { ...it, ...patch } : it)));

  const addFiles = (fileList) => {
    const items = Array.from(fileList || []).map((file) => {
      const item = { key: ++queueSeq, file, name: file.name, size: file.size, progress: 0, status: 'waiting', error: '' };
      if (!/\.zip$/i.test(file.name)) return { ...item, status: 'error', error: 'Not a .zip file' };
      if (file.size > config.maxMb * MB) return { ...item, status: 'error', error: `Larger than ${config.maxMb} MB` };
      if (file.size === 0) return { ...item, status: 'error', error: 'Empty file' };
      return item;
    });
    setQueue((q) => [...q, ...items]);
  };

  const waiting = queue.filter((it) => it.status === 'waiting');

  const handleUpload = async () => {
    if (!recipientId) {
      showToast?.('Choose a recipient first.', 'error');
      return;
    }
    if (waiting.length === 0) return;
    setUploading(true);
    let ok = 0;
    for (const item of waiting) {
      updateItem(item.key, { status: 'uploading', progress: 0 });
      const fd = new FormData();
      fd.append('recipient_id', recipientId);
      fd.append('remark', remark);
      fd.append('file', item.file);
      try {
        const { data } = await axios.post('/api/virtual-env', fd, {
          onUploadProgress: (e) => {
            const pct = e.total ? Math.round((e.loaded / e.total) * 100) : 0;
            updateItem(item.key, pct >= 100 ? { progress: 100, status: 'encrypting' } : { progress: pct });
          },
        });
        updateItem(item.key, { status: 'done', progress: 100, file: null });
        setFiles((prev) => [data, ...prev]);
        ok++;
      } catch (err) {
        updateItem(item.key, { status: 'error', error: err.response?.data?.error ?? 'Upload failed' });
      }
    }
    setUploading(false);
    if (ok) {
      showToast?.(`${ok} file${ok > 1 ? 's' : ''} encrypted.`);
      setRemark('');
      fetchRecipients();
    }
  };

  const clearFinished = () => setQueue((q) => q.filter((it) => it.status === 'waiting' || it.status === 'uploading' || it.status === 'encrypting'));

  const handleCopy = async (f) => {
    setBusyId(f.id);
    try {
      const { data } = await axios.get(`/api/virtual-env/${f.id}/text`, { responseType: 'text', transformResponse: (r) => r });
      await navigator.clipboard.writeText(data);
      showToast?.(`Copied ${formatBytes(data.length)} of text for ${f.original_name}.`);
    } catch {
      showToast?.('Could not copy to the clipboard. Use .txt instead.', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleDownload = async (f) => {
    setBusyId(f.id);
    try {
      const { data } = await axios.get(`/api/virtual-env/${f.id}/download-url`);
      window.location.href = data.url;
    } catch {
      showToast?.('Failed to download the .txt file.', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const saveRemark = async () => {
    if (!editing) return;
    const { id, value } = editing;
    try {
      const { data } = await axios.put(`/api/virtual-env/${id}/remark`, { remark: value });
      setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, remark: data.remark } : f)));
      setEditing(null);
    } catch {
      showToast?.('Failed to save remark.', 'error');
    }
  };

  const removeFromState = (ids) => {
    const gone = new Set(ids);
    setFiles((prev) => prev.filter((f) => !gone.has(f.id)));
    setSelectedIds((prev) => new Set([...prev].filter((id) => !gone.has(id))));
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await axios.delete(`/api/virtual-env/${deleteTarget.id}`);
      removeFromState([deleteTarget.id]);
      setDeleteTarget(null);
      fetchRecipients();
      showToast?.('File deleted.');
    } catch {
      showToast?.('Failed to delete file.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const handleBulkDelete = async () => {
    const ids = [...selectedIds];
    setDeleting(true);
    try {
      const { data } = await axios.post('/api/virtual-env/bulk-delete', { ids });
      removeFromState(ids);
      setConfirmBulk(false);
      fetchRecipients();
      showToast?.(`${data.deleted} file${data.deleted === 1 ? '' : 's'} deleted.`);
    } catch {
      showToast?.('Failed to delete files.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const largeBytes = config.largeCopyMb * MB;

  return (
    <>
      <div className="page-heading">
        <div>
          <h2>Virtual Env</h2>
          <p>Encrypt zip files into text for a recipient. They turn it back into the zip with venv-decoder.</p>
        </div>
        <button className="btn btn-secondary" onClick={() => setShowRecipients(true)}>
          Recipients ({recipients.length})
        </button>
      </div>

      {!config.signingKeyId && (
        <div style={{ color: '#b45309', background: '#fffbeb', padding: '10px 14px', borderRadius: 8, marginBottom: 16, fontSize: '0.9rem' }}>
          The signing key is not configured on the server (VIRTUAL_ENV_SIGNING_KEY), so files cannot be encrypted yet.
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        {[
          ['upload', 'Upload zip'],
          ['paste', 'Paste text'],
        ].map(([key, label]) => (
          <button
            key={key}
            className={`btn ${tab === key ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => switchTab(key)}
            disabled={uploading}
          >
            {label} ({files.filter((f) => (f.source || 'upload') === key).length})
          </button>
        ))}
      </div>

      {tab === 'paste' ? (
        <VirtualEnvPastePanel
          recipients={recipients}
          maxMb={config.maxMb}
          showToast={showToast}
          onSaved={fetchFiles}
        />
      ) : (
      <div className="table-wrapper" style={{ padding: 20, marginBottom: 20 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 16 }}>
            <div className="form-group">
              <label>Recipient *</label>
              {recipients.length === 0 ? (
                <button className="btn btn-secondary" onClick={() => setShowRecipients(true)}>
                  Add a recipient first
                </button>
              ) : (
                <select value={recipientId} onChange={(e) => setRecipientId(e.target.value)} disabled={uploading}>
                  <option value="">Choose…</option>
                  {recipients.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({formatFingerprint(r.fingerprint, 2)})
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="form-group">
              <label>Remark</label>
              <input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="Optional, applies to this batch" maxLength={500} disabled={uploading} />
            </div>
          </div>

          <div
            className={`upload-area${dragOver ? ' drag-over' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              addFiles(e.dataTransfer.files);
            }}
            onClick={() => fileRef.current?.click()}
          >
            <input
              ref={fileRef}
              type="file"
              accept=".zip,application/zip"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <div className="upload-icon">🗜️</div>
            <p>Click or drag .zip files here (max {config.maxMb} MB each)</p>
          </div>

          {queue.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {queue.map((it) => (
                <div key={it.key} className="progress-wrapper" style={{ marginTop: 0 }}>
                  <div className="progress-label">
                    <span>
                      {it.name} <span className="muted-text">({formatBytes(it.size)})</span>
                    </span>
                    <span
                      style={{
                        color: it.status === 'error' ? '#ef4444' : it.status === 'done' ? '#15803d' : '#64748b',
                      }}
                    >
                      {it.status === 'waiting' && 'Waiting'}
                      {it.status === 'uploading' && `Uploading ${it.progress}%`}
                      {it.status === 'encrypting' && 'Encrypting…'}
                      {it.status === 'done' && '✓ Done'}
                      {it.status === 'error' && `✕ ${it.error}`}
                    </span>
                  </div>
                  {(it.status === 'uploading' || it.status === 'encrypting' || it.status === 'done') && (
                    <div className="progress-bar-track">
                      <div className="progress-bar-fill" style={{ width: `${it.progress}%` }} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', gap: 10 }}>
            <button
              className="btn btn-primary"
              onClick={handleUpload}
              disabled={uploading || waiting.length === 0 || !recipientId || !config.signingKeyId}
            >
              {uploading ? 'Working…' : `Encrypt & Upload${waiting.length ? ` (${waiting.length})` : ''}`}
            </button>
            {queue.length > 0 && (
              <button className="btn btn-secondary" onClick={clearFinished} disabled={uploading}>
                Clear list
              </button>
            )}
          </div>
        </div>
      </div>
      )}

      {tab === 'paste' && (
        <p className="muted-text" style={{ marginBottom: 12 }}>
          Sender: <code>node venv-decoder.js encrypt file.zip --to recipient-public.pem</code>, then paste each part above.
          Recipient: click <strong>Copy</strong> (or <strong>.txt</strong>) on a row, then run{' '}
          <code>node venv-decoder.js decrypt</code> (or <code>decrypt file.txt</code>) and enter their password.
        </p>
      )}

      <div className="listing-toolbar">
        <label className="search-field">
          <span>Search files</span>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by file name, recipient, remark, or uploader"
          />
        </label>
        {selectedIds.size > 0 && (
          <button className="btn btn-danger" onClick={() => setConfirmBulk(true)}>
            Delete ({selectedIds.size})
          </button>
        )}
      </div>

      <div className="table-wrapper">
        {loading ? (
          <div style={{ padding: '48px', textAlign: 'center', color: '#94a3b8' }}>Loading…</div>
        ) : listError ? (
          <div style={{ padding: '24px', color: '#ef4444' }}>{listError}</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th style={{ width: 36 }}>
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all" />
                </th>
                <th>File</th>
                <th>Recipient</th>
                <th className="col-hide-mobile">Size</th>
                <th className="col-hide-mobile">SHA-256</th>
                <th className="col-hide-mobile">Remark</th>
                <th className="col-hide-mobile">Uploaded</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredFiles.length === 0 ? (
                <tr className="empty-row">
                  <td colSpan={8}>{tabFiles.length === 0 ? (tab === 'paste' ? 'No pasted texts yet.' : 'No files yet.') : 'No files match your search.'}</td>
                </tr>
              ) : (
                filteredFiles.map((f) => {
                  const large = Number(f.text_size_bytes) > largeBytes;
                  return (
                    <tr key={f.id}>
                      <td>
                        <input type="checkbox" checked={selectedIds.has(f.id)} onChange={() => toggleSelect(f.id)} aria-label={`Select ${f.original_name}`} />
                      </td>
                      <td style={{ fontWeight: 500, wordBreak: 'break-all' }}>{f.original_name}</td>
                      <td>
                        {f.recipient_name}
                        <div className="muted-text" style={{ fontSize: '0.75rem', fontFamily: 'monospace' }} title={f.recipient_fingerprint}>
                          {formatFingerprint(f.recipient_fingerprint, 2)}
                          {f.recipient_id ? '' : ' (removed)'}
                        </div>
                      </td>
                      <td className="col-hide-mobile" style={{ whiteSpace: 'nowrap' }}>
                        {formatBytes(f.size_bytes)}
                        <div className="muted-text" style={{ fontSize: '0.75rem' }}>text {formatBytes(f.text_size_bytes)}</div>
                      </td>
                      <td className="col-hide-mobile">
                        <button
                          className="cell-link"
                          style={{ fontFamily: 'monospace', fontSize: '0.8rem', background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}
                          title={`${f.sha256} (click to copy)`}
                          onClick={() => navigator.clipboard.writeText(f.sha256).then(() => showToast?.('SHA-256 copied.'))}
                        >
                          {f.sha256.slice(0, 12)}…
                        </button>
                      </td>
                      <td className="col-hide-mobile" style={{ minWidth: 140 }}>
                        {editing?.id === f.id ? (
                          <input
                            autoFocus
                            value={editing.value}
                            maxLength={500}
                            onChange={(e) => setEditing({ id: f.id, value: e.target.value })}
                            onBlur={saveRemark}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') saveRemark();
                              if (e.key === 'Escape') setEditing(null);
                            }}
                            style={{ width: '100%', padding: '4px 6px', fontSize: '0.85rem' }}
                          />
                        ) : (
                          <span
                            style={{ cursor: 'pointer', color: f.remark ? undefined : '#94a3b8' }}
                            title="Click to edit"
                            onClick={() => setEditing({ id: f.id, value: f.remark ?? '' })}
                          >
                            {f.remark || 'Add remark'}
                          </span>
                        )}
                      </td>
                      <td className="col-hide-mobile" style={{ whiteSpace: 'nowrap' }}>
                        {formatSingaporeDateTime(f.created_date)}
                        <div className="muted-text" style={{ fontSize: '0.75rem' }}>by {f.uploaded_by}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button
                            className="btn btn-secondary"
                            style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                            onClick={() => handleCopy(f)}
                            disabled={busyId === f.id}
                            title={large ? 'Large: send as .txt or shared drive, not email/chat' : 'Copy the text to the clipboard'}
                          >
                            {busyId === f.id ? '…' : large ? 'Copy ⚠' : 'Copy'}
                          </button>
                          <button
                            className="btn btn-secondary"
                            style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                            onClick={() => handleDownload(f)}
                            disabled={busyId === f.id}
                          >
                            .txt
                          </button>
                          <button
                            className="btn btn-danger"
                            style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                            onClick={() => setDeleteTarget(f)}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}
      </div>

      {showRecipients && (
        <VirtualEnvRecipientsModal
          recipients={recipients}
          onChanged={fetchRecipients}
          onClose={() => setShowRecipients(false)}
          showToast={showToast}
        />
      )}

      {deleteTarget && (
        <ConfirmModal
          title="Delete file"
          message={
            <>
              Delete <strong>{deleteTarget.original_name}</strong>? The encrypted text is removed from storage and cannot be
              downloaded again.
            </>
          }
          confirmLabel="Delete"
          busy={deleting}
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {confirmBulk && (
        <ConfirmModal
          title="Delete files"
          message={`Delete ${selectedIds.size} selected file${selectedIds.size === 1 ? '' : 's'}? This cannot be undone.`}
          confirmLabel="Delete"
          busy={deleting}
          onConfirm={handleBulkDelete}
          onCancel={() => setConfirmBulk(false)}
        />
      )}
    </>
  );
}
