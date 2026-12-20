import { useCallback, useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { apiUrl } from '../lib/api';
import './AdminAuditLogs.css';

// The type tabs mirror the AdminPanel Logs tab (All / System / User /
// Attendance), and a row belongs to a tab the same way the server filters
// it: by its target_type, or by the action's prefix when the row has no
// target_type (browser-written rows carry actions like 'attendance.mark').
const LOG_TYPES = ['all', 'system', 'user', 'attendance'];

// Malaysia wall-clock date (Asia/Kuala_Lumpur is a fixed UTC+8 offset with
// no DST), as YYYY-MM-DD, for the filter window's defaults.
function malaysiaToday() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function shiftDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const DEFAULT_FROM = shiftDays(malaysiaToday(), -29);
const DEFAULT_TO = malaysiaToday();

function logTypeKey(log) {
  if (log.target_type) return log.target_type.toLowerCase();
  const prefix = (log.action || '').split('.')[0].toLowerCase();
  return LOG_TYPES.includes(prefix) ? prefix : 'system';
}

function formatTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function getInitials(name) {
  return (name || '?').split(' ').map(n => n[0]).filter(Boolean).join('').slice(0, 2).toUpperCase();
}

export default function AdminAuditLogs() {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;
  const avatarColors = ['r', 'y', 'g', 'o', 'k'];

  // Filters: the date window (YYYY-MM-DD), a debounced search term and the
  // active type tab. page is 1-based.
  const [from, setFrom] = useState(DEFAULT_FROM);
  const [to, setTo] = useState(DEFAULT_TO);
  const [search, setSearch] = useState('');
  const [type, setType] = useState('all');
  const [page, setPage] = useState(1);

  // The list refetches after typing pauses, not on every keystroke.
  const [searchQuery, setSearchQuery] = useState('');
  useEffect(function debounceSearch() {
    const timer = setTimeout(() => setSearchQuery(search.trim()), 400);
    return function cleanup() { clearTimeout(timer); };
  }, [search]);

  // List state as the server answers it: { rows, total, page, per_page }.
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [perPage, setPerPage] = useState(50);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);

  // Any filter change sends the reader back to page 1 (state mirror during
  // render, per react-hooks/set-state-in-effect).
  const queryKey = `${from}|${to}|${searchQuery}|${type}`;
  const [prevQueryKey, setPrevQueryKey] = useState(queryKey);
  if (prevQueryKey !== queryKey) {
    setPrevQueryKey(queryKey);
    setPage(1);
  }

  const totalPages = Math.max(1, Math.ceil(total / perPage));

  // GET /api/admin/audit-logs once the session is known. The cancelled flag
  // stops a late response from landing after unmount or after a newer
  // request has taken over.
  useEffect(function fetchAuditLogs() {
    if (authLoading) return undefined;
    let cancelled = false;

    async function load() {
      if (!token) {
        setError('You must be signed in as an admin to see the audit trail.');
        setLoading(false);
        return;
      }
      setLoading(true);
      const params = new URLSearchParams({ from, to, type, page: String(page) });
      if (searchQuery) params.set('q', searchQuery);
      try {
        const res = await fetch(apiUrl(`/api/admin/audit-logs?${params.toString()}`), {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error || `The server refused the request (code ${res.status}).`);
        }
        const body = await res.json();
        if (cancelled) return;
        setRows(Array.isArray(body.rows) ? body.rows : []);
        setTotal(Number(body.total) || 0);
        setPerPage(Number(body.per_page) || 50);
        setError('');
      } catch (err) {
        if (cancelled) return;
        console.warn('AdminAuditLogs: list fetch failed', err);
        setRows([]);
        setTotal(0);
        setError(err.message || 'Could not reach the server. Try again.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return function cleanup() { cancelled = true; };
  }, [authLoading, token, from, to, searchQuery, type, page]);

  // Export CSV: the export route with the same filters, saved as a file
  // download. A failure leaves the red error line set.
  const runExport = useCallback(async function runExport() {
    if (!token) {
      setError('You must be signed in as an admin to download an export.');
      return;
    }
    setExporting(true);
    setError('');
    const params = new URLSearchParams({ from, to, type });
    if (searchQuery) params.set('q', searchQuery);
    try {
      const res = await fetch(apiUrl(`/api/admin/audit-logs/export?${params.toString()}`), {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setError(body?.error || `The server refused the export (code ${res.status}).`);
      } else {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'audit-logs.csv';
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      console.warn('AdminAuditLogs: export failed', err);
      setError('Could not reach the server. Try again.');
    }
    setExporting(false);
  }, [token, from, to, searchQuery, type]);

  function clearFilters() {
    setFrom(DEFAULT_FROM);
    setTo(DEFAULT_TO);
    setSearch('');
    setSearchQuery('');
    setType('all');
  }

  return (
    <div className="adminaudit-page">
      <div className="page-header">
        <div>
          <h1><span className="word k">Audit</span> <span className="word r">Trail</span></h1>
          <p className="page-subtitle">
            Every manual attendance mark and pupil change made from the browser, newest first.
          </p>
        </div>
        <div className="adminaudit-header-actions">
          <button
            type="button"
            className="btn btn-outline adminaudit-export-btn"
            onClick={runExport}
            disabled={exporting || loading}
          >
            <Download size={16} /> Export CSV
          </button>
        </div>
      </div>

      <div className="adminaudit-card">
        <div className="adminaudit-filters">
          <div className="adminaudit-dates">
            <label className="adminaudit-date-label" htmlFor="adminaudit-from">From</label>
            <input
              id="adminaudit-from"
              type="date"
              className="adminaudit-date-input"
              value={from}
              max={to}
              onChange={e => setFrom(e.target.value)}
            />
            <label className="adminaudit-date-label" htmlFor="adminaudit-to">To</label>
            <input
              id="adminaudit-to"
              type="date"
              className="adminaudit-date-input"
              value={to}
              min={from}
              onChange={e => setTo(e.target.value)}
            />
          </div>
          <input
            type="search"
            className="adminaudit-search"
            placeholder="Action or name"
            value={search}
            onChange={e => setSearch(e.target.value)}
            aria-label="Search the audit trail"
          />
          <div className="adminaudit-type-buttons">
            {LOG_TYPES.map(t => (
              <button
                key={t}
                type="button"
                className={`btn ${type === t ? 'btn-primary' : 'btn-outline'}`}
                onClick={() => setType(t)}
              >
                {t.charAt(0).toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-outline" onClick={clearFilters}>
            Clear filters
          </button>
        </div>

        {error && <p className="adminaudit-error" role="alert">{error}</p>}

        {loading ? (
          <div className="adminaudit-loading">Loading the audit trail...</div>
        ) : rows.length === 0 ? (
          <div className="empty-state adminaudit-empty">No results found.</div>
        ) : (
          <>
            <ul className="adminaudit-timeline">
              {rows.map((log, i) => {
                const actorName = log.actor_name || 'System';
                const targetLabel = log.target_type
                  ? `${log.target_type}${log.target_id ? ` #${String(log.target_id).slice(0, 8)}` : ''}`
                  : '';
                const typeKey = logTypeKey(log);
                return (
                  <li key={log.id} className={`adminaudit-item type-${typeKey}`}>
                    <span className="adminaudit-dot" aria-hidden="true" />
                    <div className="adminaudit-time mono">{formatTimestamp(log.created_at)}</div>
                    <div className="adminaudit-body">
                      <div className="adminaudit-head">
                        <div className="adminaudit-actor">
                          <div className={`avatar ${avatarColors[i % avatarColors.length]}`}>{getInitials(actorName)}</div>
                          <strong>{actorName}</strong>
                        </div>
                        {log.target_type && (
                          <span className={`adminaudit-badge adminaudit-badge-${typeKey}`}>
                            {log.target_type.charAt(0).toUpperCase() + log.target_type.slice(1)}
                          </span>
                        )}
                      </div>
                      <p className="adminaudit-action">
                        {log.action}{targetLabel ? <span className="mono adminaudit-target"> &bull; {targetLabel}</span> : null}
                      </p>
                      {log.metadata && Object.keys(log.metadata).length > 0 && (
                        <pre className="adminaudit-metadata mono">{JSON.stringify(log.metadata, null, 0)}</pre>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="adminaudit-pagination">
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page <= 1}
              >
                Previous
              </button>
              <span className="adminaudit-page-label">Page {page} of {totalPages}</span>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
              >
                Next
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
