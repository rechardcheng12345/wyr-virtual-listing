import { useState } from 'react';
import axios from 'axios';
import ConfirmModal from './ConfirmModal';
import { formatSingaporeDateTime } from '../utils/dateTime';

export const formatFingerprint = (fp, groups = 16) =>
  (fp || '').match(/.{1,4}/g)?.slice(0, groups).join(' ') ?? '';

export default function VirtualEnvRecipientsModal({ recipients, onChanged, onClose, showToast }) {
  const [name, setName] = useState('');
  const [publicKey, setPublicKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const handleAdd = async (e) => {
    e.preventDefault();
    if (!name.trim() || !publicKey.trim()) {
      setError('Name and public key are required.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const { data } = await axios.post('/api/virtual-env/recipients', { name: name.trim(), public_key: publicKey.trim() });
      setName('');
      setPublicKey('');
      onChanged();
      showToast?.(`Recipient "${data.name}" added. Fingerprint starts ${formatFingerprint(data.fingerprint, 4)}.`);
    } catch (err) {
      setError(err.response?.data?.error ?? 'Failed to add recipient.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await axios.delete(`/api/virtual-env/recipients/${deleteTarget.id}`);
      setDeleteTarget(null);
      onChanged();
      showToast?.('Recipient removed.');
    } catch (err) {
      showToast?.(err.response?.data?.error ?? 'Failed to remove recipient.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal modal-wide">
        <div className="modal-header">
          <h2>Recipients</h2>
          <button className="modal-close" onClick={onClose} disabled={saving}>×</button>
        </div>

        <div className="modal-body">
          <p className="muted-text" style={{ marginBottom: 12 }}>
            Each recipient runs <code>venv-decoder init</code> and sends you their public key. Before adding it,
            confirm the first groups of the fingerprint with them by phone or another channel.
          </p>

          <div className="table-wrapper" style={{ marginBottom: 20 }}>
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Fingerprint</th>
                  <th className="col-hide-mobile">Files</th>
                  <th className="col-hide-mobile">Added</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {recipients.length === 0 ? (
                  <tr className="empty-row">
                    <td colSpan={5}>No recipients yet. Add one below.</td>
                  </tr>
                ) : (
                  recipients.map((r) => (
                    <tr key={r.id}>
                      <td style={{ fontWeight: 500 }}>{r.name}</td>
                      <td style={{ fontFamily: 'monospace', fontSize: '0.8rem' }} title={r.fingerprint}>
                        {formatFingerprint(r.fingerprint, 8)}…
                      </td>
                      <td className="col-hide-mobile">{r.file_count}</td>
                      <td className="col-hide-mobile" style={{ whiteSpace: 'nowrap' }}>
                        {formatSingaporeDateTime(r.created_date)}
                        <div className="muted-text" style={{ fontSize: '0.75rem' }}>by {r.created_by}</div>
                      </td>
                      <td>
                        <button
                          className="btn btn-danger"
                          style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                          onClick={() => setDeleteTarget(r)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <form onSubmit={handleAdd} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 style={{ fontSize: '1rem' }}>Add recipient</h3>
            {error && (
              <div style={{ color: '#ef4444', fontSize: '0.85rem', background: '#fef2f2', padding: '8px 12px', borderRadius: 8 }}>
                {error}
              </div>
            )}
            <div className="form-group">
              <label>Name *</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Client A – office PC" maxLength={100} />
            </div>
            <div className="form-group">
              <label>Public key *</label>
              <textarea
                rows={8}
                value={publicKey}
                onChange={(e) => setPublicKey(e.target.value)}
                placeholder={'-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----'}
                style={{ fontFamily: 'monospace', fontSize: '0.8rem' }}
              />
            </div>
            <div>
              <button className="btn btn-primary" type="submit" disabled={saving}>
                {saving ? 'Adding…' : 'Add Recipient'}
              </button>
            </div>
          </form>
        </div>
      </div>

      {deleteTarget && (
        <ConfirmModal
          title="Remove recipient"
          message={
            <>
              Remove <strong>{deleteTarget.name}</strong>? Existing files stay in the list and can still be decrypted by
              them, but you can no longer encrypt new files for this key.
            </>
          }
          confirmLabel="Remove"
          busy={deleting}
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
