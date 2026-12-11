import { useEffect, useState, useCallback, useMemo } from 'react';
import axios from 'axios';
import AddProductModal from './components/AddProductModal';
import EditProductModal from './components/EditProductModal';
import DetailsModal from './components/DetailsModal';
import SendModal from './components/SendModal';
import ConfirmModal from './components/ConfirmModal';
import LoginPage from './components/LoginPage';
import EmailHistoryPage from './components/EmailHistoryPage';
import KeyIssuerPage from './components/KeyIssuerPage';
import CardCopyPage from './components/CardCopyPage';
import CardReadRequestsPage from './components/CardReadRequestsPage';
import VirtualEnvPage from './components/VirtualEnvPage';
import { filterListingsByText } from './utils/filterListings';
import './styles/global.css';

const IconEdit = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
  </svg>
);

const IconEye = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

const IconPlus = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
    <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

const IconSend = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="22" y1="2" x2="11" y2="13" />
    <polygon points="22 2 15 22 11 13 2 9 22 2" />
  </svg>
);

const IconTrash = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6M14 11v6" />
    <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
  </svg>
);

const SENT_EMAIL_MESSAGE =
  'Hi Boss, the email has been sent successfully. You may download the file from your inbox, or please check your spam/junk folder if it is not there.';

const IconCopy = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

const IconMenu = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="3" y1="18" x2="21" y2="18" />
  </svg>
);

let onUnauthorized = () => {};
const isApi = (url = '') => url.startsWith('/api/');

axios.interceptors.request.use((config) => {
  const token = localStorage.getItem('vl_token');
  if (token && isApi(config.url)) {
    config.headers = config.headers ?? {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

axios.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err?.response?.status === 401 && isApi(err.config?.url) && !['/api/l', '/api/l/otp'].includes(err.config.url)) {
      onUnauthorized();
    }
    return Promise.reject(err);
  }
);

export default function App() {
  const [user, setUser] = useState(() => {
    try {
      const raw = localStorage.getItem('vl_user');
      return raw && localStorage.getItem('vl_token') ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });

  const logout = useCallback(() => {
    localStorage.removeItem('vl_user');
    localStorage.removeItem('vl_token');
    setUser(null);
  }, []);

  onUnauthorized = logout;

  if (!user) {
    return (
      <LoginPage
        onLoggedIn={({ user: u, token }) => {
          localStorage.setItem('vl_user', JSON.stringify(u));
          localStorage.setItem('vl_token', token);
          setUser(u);
        }}
      />
    );
  }

  return <MainApp user={user} onLogout={logout} />;
}

function MainApp({ user, onLogout }) {
  const [listings, setListings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchText, setSearchText] = useState('');
  const [activePage, setActivePage] = useState('virtual-listing');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(true);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [currentPage, setCurrentPage] = useState(1);
  const [toast, setToast] = useState(null);

  const [showAdd, setShowAdd] = useState(false);
  const [showSend, setShowSend] = useState(false);
  const [editItem, setEditItem] = useState(null);
  const [detailItem, setDetailItem] = useState(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const fetchListings = useCallback(async () => {
    try {
      const { data } = await axios.get('/api/listings');
      setListings(data);
    } catch {
      showToast('Failed to load listings.', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchListings(); }, [fetchListings]);

  const showToast = (message, type = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3500);
  };

  const toggleSelect = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const filteredListings = useMemo(
    () => filterListingsByText(listings, searchText),
    [listings, searchText]
  );

  const ITEMS_PER_PAGE = 25;
  const totalPages = Math.max(1, Math.ceil(filteredListings.length / ITEMS_PER_PAGE));
  const paginatedListings = filteredListings.slice(
    (currentPage - 1) * ITEMS_PER_PAGE,
    currentPage * ITEMS_PER_PAGE
  );

  useEffect(() => { setCurrentPage(1); }, [searchText]);

  const toggleSelectAll = () => {
    const pageIds = paginatedListings.map((l) => l.id);
    if (pageIds.length === 0) return;
    if (pageIds.every((id) => selectedIds.has(id))) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        pageIds.forEach((id) => next.delete(id));
        return next;
      });
    } else {
      setSelectedIds((prev) => new Set([...prev, ...pageIds]));
    }
  };

  const handleAdded = (listing) => {
    setListings((prev) => [listing, ...prev]);
    setShowAdd(false);
    showToast(`"${listing.product_name}" added successfully.`);
  };

  const handleUpdated = (listing) => {
    setListings((prev) => prev.map((l) => (l.id === listing.id ? listing : l)));
    setEditItem(null);
    showToast(`"${listing.product_name}" updated successfully.`);
  };

  const handleSent = async () => {
    setShowSend(false);
    setSelectedIds(new Set());
    try {
      await navigator.clipboard.writeText(SENT_EMAIL_MESSAGE);
      showToast('Email sent successfully. Message copied to clipboard.');
    } catch {
      showToast('Email sent successfully.');
    }
  };

  const handleCopyMessage = async () => {
    try {
      await navigator.clipboard.writeText(SENT_EMAIL_MESSAGE);
      showToast('Message copied to clipboard.');
    } catch {
      showToast('Failed to copy message.', 'error');
    }
  };

  const confirmDeleteSelected = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setDeleting(true);
    try {
      const results = await Promise.allSettled(
        ids.map((id) => axios.delete(`/api/listings/${id}`))
      );
      const deletedIds = new Set();
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') deletedIds.add(ids[i]);
      });
      const failed = ids.length - deletedIds.size;

      setListings((prev) => prev.filter((l) => !deletedIds.has(l.id)));
      setSelectedIds(new Set());
      setShowDeleteConfirm(false);

      if (failed === 0) {
        showToast(`Deleted ${deletedIds.size} item${deletedIds.size !== 1 ? 's' : ''}.`);
      } else {
        showToast(`Deleted ${deletedIds.size}, ${failed} failed.`, 'error');
      }
    } catch {
      showToast('Failed to delete selected items.', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const selectedNames = listings
    .filter((l) => selectedIds.has(l.id))
    .map((l) => l.product_name);

  const allSelected = paginatedListings.length > 0 && paginatedListings.every((l) => selectedIds.has(l.id));
  const someSelected = selectedIds.size > 0;
  const hasSearch = searchText.trim().length > 0;

  return (
    <div className="app-shell">
      {!sidebarCollapsed && (
        <div className="sidebar-backdrop" onClick={() => setSidebarCollapsed(true)} />
      )}
      <aside className={`sidebar${sidebarCollapsed ? ' collapsed' : ''}`}>
        <div className="sidebar-brand">
          <img src="/logo.jpeg" alt="WYR" />
          <span className="sidebar-label">WYR</span>
          <button
            className="sidebar-toggle"
            type="button"
            onClick={() => setSidebarCollapsed((prev) => !prev)}
            aria-label={sidebarCollapsed ? 'Expand menu' : 'Collapse menu'}
            title={sidebarCollapsed ? 'Expand menu' : 'Collapse menu'}
          >
            {sidebarCollapsed ? '›' : '‹'}
          </button>
        </div>
        <nav className="sidebar-nav">
          <button
            className={activePage === 'virtual-listing' ? 'active' : ''}
            onClick={() => { setActivePage('virtual-listing'); setSidebarCollapsed(true); }}
            title="Virtual Listing"
          >
            <span className="sidebar-icon">VL</span>
            <span className="sidebar-label">Virtual Listing</span>
          </button>
          <button
            className={activePage === 'email-history' ? 'active' : ''}
            onClick={() => { setActivePage('email-history'); setSidebarCollapsed(true); }}
            title="Email History"
          >
            <span className="sidebar-icon">EH</span>
            <span className="sidebar-label">Email History</span>
          </button>
          <button
            className={activePage === 'key-issuer' ? 'active' : ''}
            onClick={() => { setActivePage('key-issuer'); setSidebarCollapsed(true); }}
            title="Mykad Key Issuer"
          >
            <span className="sidebar-icon">KI</span>
            <span className="sidebar-label">Mykad Key Issuer</span>
          </button>
          <button
            className={activePage === 'card-copy' ? 'active' : ''}
            onClick={() => { setActivePage('card-copy'); setSidebarCollapsed(true); }}
            title="Card Copy Program"
          >
            <span className="sidebar-icon">CC</span>
            <span className="sidebar-label">Card Copy Program</span>
          </button>
          <button
            className={activePage === 'card-reads' ? 'active' : ''}
            onClick={() => { setActivePage('card-reads'); setSidebarCollapsed(true); }}
            title="Card Read Requests"
          >
            <span className="sidebar-icon">CR</span>
            <span className="sidebar-label">Card Read Requests</span>
          </button>
          <button
            className={activePage === 'virtual-env' ? 'active' : ''}
            onClick={() => { setActivePage('virtual-env'); setSidebarCollapsed(true); }}
            title="Virtual Env"
          >
            <span className="sidebar-icon">VE</span>
            <span className="sidebar-label">Virtual Env</span>
          </button>
        </nav>
      </aside>

      <main className="app-container">
        <div className="header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              className="icon-btn mobile-menu-btn"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="Open menu"
            >
              <IconMenu />
            </button>
            <h1>
              {activePage === 'virtual-listing'
                ? 'Virtual Listing'
                : activePage === 'email-history'
                ? 'Email History'
                : activePage === 'card-copy'
                ? 'Card Copy Program'
                : activePage === 'card-reads'
                ? 'Card Read Requests'
                : activePage === 'virtual-env'
                ? 'Virtual Env'
                : 'Mykad Key Issuer'}
            </h1>
          </div>
          <div className="header-actions">
            <span style={{ fontSize: '0.85rem', color: '#64748b' }}>Hi, {user.username}</span>
            <button
              className="btn btn-secondary"
              onClick={onLogout}
              style={{ padding: '6px 12px', fontSize: '0.8rem' }}
            >
              Logout
            </button>
            {activePage === 'virtual-listing' && someSelected && (
              <>
                <button className="btn btn-send" onClick={() => setShowSend(true)}>
                  <IconSend />
                  To Send ({selectedIds.size})
                </button>
                <button className="btn btn-danger" onClick={() => setShowDeleteConfirm(true)}>
                  <IconTrash />
                  Delete ({selectedIds.size})
                </button>
              </>
            )}
            {activePage === 'virtual-listing' && (
              <button className="btn btn-secondary" onClick={handleCopyMessage}>
                <IconCopy />
                Copy
              </button>
            )}
            {activePage === 'virtual-listing' && (
              <button className="btn btn-primary" onClick={() => setShowAdd(true)}>
                <IconPlus />
                Add Product
              </button>
            )}
          </div>
        </div>

        {activePage === 'key-issuer' ? (
          <KeyIssuerPage user={user} showToast={showToast} />
        ) : activePage === 'card-copy' ? (
          <CardCopyPage showToast={showToast} />
        ) : activePage === 'card-reads' ? (
          <CardReadRequestsPage />
        ) : activePage === 'virtual-env' ? (
          <VirtualEnvPage showToast={showToast} />
        ) : activePage === 'email-history' ? (
          <EmailHistoryPage />
        ) : (
          <>
      {someSelected && (
        <div className="selection-bar">
          {selectedIds.size} item{selectedIds.size !== 1 ? 's' : ''} selected
          <button
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6366f1', fontSize: '0.85rem', textDecoration: 'underline', padding: 0 }}
            onClick={() => setSelectedIds(new Set())}
          >
            Clear selection
          </button>
        </div>
      )}

      <div className="listing-toolbar">
        <label className="search-field">
          <span>Search listings</span>
          <input
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search by product name or SKU"
          />
        </label>
      </div>

      <div className="table-wrapper">
        {loading ? (
          <div style={{ padding: '48px', textAlign: 'center', color: '#94a3b8' }}>
            Loading…
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th style={{ width: 40 }}>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleSelectAll}
                    title={allSelected ? 'Deselect all' : 'Select all'}
                  />
                </th>
                <th>SKU</th>
                <th>Product Name</th>
                <th className="col-hide-mobile">Product Format</th>
                <th className="col-hide-mobile">URL Link</th>
                <th className="col-hide-mobile">Size</th>
                <th>Created Date</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {paginatedListings.length === 0 ? (
                <tr className="empty-row">
                  <td colSpan={8}>
                    {hasSearch ? 'No listings match your search.' : 'No listings yet. Click "Add Product" to get started.'}
                  </td>
                </tr>
              ) : (
                paginatedListings.map((l) => (
                  <tr key={l.id} className={selectedIds.has(l.id) ? 'selected' : ''}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selectedIds.has(l.id)}
                        onChange={() => toggleSelect(l.id)}
                      />
                    </td>
                    <td>{l.sku}</td>
                    <td style={{ fontWeight: 500 }}>{l.product_name}</td>
                    <td className="col-hide-mobile">{l.product_format ?? '—'}</td>
                    <td className="cell-link col-hide-mobile">
                      {l.url_link ? (
                        <a href={l.url_link} target="_blank" rel="noreferrer" title={l.url_link}>
                          {l.url_link}
                        </a>
                      ) : '—'}
                    </td>
                    <td className="col-hide-mobile">{l.size ?? '—'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {new Date(l.created_date).toLocaleDateString()}
                    </td>
                    <td>
                      <div className="actions-cell">
                        <button
                          className="icon-btn edit"
                          title="Edit"
                          onClick={() => setEditItem(l)}
                        >
                          <IconEdit />
                        </button>
                        <button
                          className="icon-btn view"
                          title="View Details"
                          onClick={() => setDetailItem(l)}
                        >
                          <IconEye />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>

      {filteredListings.length > 0 && (
        <div className="pagination">
          <span className="pagination-info">
            {filteredListings.length === 0 ? '0' : (currentPage - 1) * ITEMS_PER_PAGE + 1}–
            {Math.min(currentPage * ITEMS_PER_PAGE, filteredListings.length)} of {filteredListings.length} items
          </span>
          <div className="pagination-controls">
            <button
              className="page-btn"
              disabled={currentPage === 1}
              onClick={() => setCurrentPage(1)}
              aria-label="First page"
            >«</button>
            <button
              className="page-btn"
              disabled={currentPage === 1}
              onClick={() => setCurrentPage((p) => p - 1)}
              aria-label="Previous page"
            >‹</button>
            {Array.from({ length: totalPages }, (_, i) => i + 1)
              .filter((p) => p === 1 || p === totalPages || Math.abs(p - currentPage) <= 1)
              .reduce((acc, p, idx, arr) => {
                if (idx > 0 && p - arr[idx - 1] > 1) acc.push('...');
                acc.push(p);
                return acc;
              }, [])
              .map((p, i) =>
                p === '...' ? (
                  <span key={`ellipsis-${i}`} className="page-ellipsis">…</span>
                ) : (
                  <button
                    key={p}
                    className={`page-btn${p === currentPage ? ' active' : ''}`}
                    onClick={() => setCurrentPage(p)}
                  >{p}</button>
                )
              )}
            <button
              className="page-btn"
              disabled={currentPage === totalPages}
              onClick={() => setCurrentPage((p) => p + 1)}
              aria-label="Next page"
            >›</button>
            <button
              className="page-btn"
              disabled={currentPage === totalPages}
              onClick={() => setCurrentPage(totalPages)}
              aria-label="Last page"
            >»</button>
          </div>
        </div>
      )}

      {showAdd && (
        <AddProductModal onClose={() => setShowAdd(false)} onAdded={handleAdded} />
      )}
      {editItem && (
        <EditProductModal
          listing={editItem}
          onClose={() => setEditItem(null)}
          onUpdated={handleUpdated}
        />
      )}
      {detailItem && (
        <DetailsModal listing={detailItem} onClose={() => setDetailItem(null)} />
      )}
      {showSend && (
        <SendModal
          selectedIds={Array.from(selectedIds)}
          onClose={() => setShowSend(false)}
          onSent={handleSent}
        />
      )}
      {showDeleteConfirm && (
        <ConfirmModal
          title={`Delete ${selectedIds.size} item${selectedIds.size !== 1 ? 's' : ''}?`}
          confirmLabel="Delete"
          variant="danger"
          busy={deleting}
          onCancel={() => !deleting && setShowDeleteConfirm(false)}
          onConfirm={confirmDeleteSelected}
          message={
            <>
              <p style={{ margin: 0 }}>
                You're about to permanently delete the following
                {selectedIds.size !== 1 ? ' items' : ' item'}:
              </p>
              <ul style={{ margin: '8px 0 0', paddingLeft: 20, color: '#475569', maxHeight: 160, overflowY: 'auto' }}>
                {selectedNames.slice(0, 10).map((n, i) => (
                  <li key={i} style={{ marginBottom: 2 }}>{n}</li>
                ))}
                {selectedNames.length > 10 && (
                  <li style={{ color: '#94a3b8' }}>…and {selectedNames.length - 10} more</li>
                )}
              </ul>
              <p style={{ margin: '12px 0 0', color: '#b91c1c', fontSize: '0.88rem' }}>
                The database entries and their S3 files will be removed. This cannot be undone.
              </p>
            </>
          }
        />
      )}

          </>
        )}

        {toast && (
          <div className={`toast ${toast.type}`}>{toast.message}</div>
        )}
      </main>
    </div>
  );
}
