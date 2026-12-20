import { useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { apiUrl } from '../lib/api';
import './AdminConsents.css';

// Timestamps from the route (asked_at, revoked_at) are ISO instants. The
// tables show the calendar date in the app's usual en-GB short form, or null
// when there is no date to show (a pupil never asked, a refused pupil).
function shortDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

// One pupil cell: the name in bold with the year and class under it, the
// same "Year n Class" wording the Students page uses.
function PupilCell({ pupil }) {
  const className = pupil.class_name ? `Year ${pupil.year_num} ${pupil.class_name}` : `Year ${pupil.year_num}`;
  return (
    <td>
      <span className="adminconsents-pupil">{pupil.full_name}</span>
      <span className="adminconsents-class">{className}</span>
    </td>
  );
}

export default function AdminConsents() {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;

  // GET /api/admin/consents once the session is known. The setStates run
  // inside the async load (never synchronously in the effect body) and the
  // cancelled flag stops a late response from landing after unmount.
  const [consents, setConsents] = useState(null);
  const [fetchState, setFetchState] = useState('loading'); // 'loading' | 'ok' | 'failed'

  useEffect(function fetchConsents() {
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      if (!token) {
        setFetchState('failed');
        return;
      }
      try {
        const res = await fetch(apiUrl('/api/admin/consents'), {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`GET /api/admin/consents responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setConsents(body);
        setFetchState('ok');
      } catch (err) {
        if (cancelled) return;
        console.warn('AdminConsents: /api/admin/consents fetch failed', err);
        setFetchState('failed');
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, token]);

  const counts = consents?.counts ?? { pending: 0, granted: 0, withdrawn: 0, refused: 0 };
  const pending = consents?.pending ?? [];
  const withdrawn = consents?.withdrawn ?? [];

  return (
    <div className="adminconsents-page">
      <div className="page-header">
        <div>
          <h1><span className="word k">Consents</span></h1>
          <p className="page-subtitle">
            Parent answers for face data: who said yes, who said no, and who has not answered.
          </p>
        </div>
      </div>

      <p className="adminconsents-note">
        Feeling readings stop for a withdrawn child. The stored face keeps working until it is removed under Face Registration.
      </p>

      {fetchState === 'loading' && (
        <p className="adminconsents-status" role="status">Loading the consent lists</p>
      )}
      {fetchState === 'failed' && (
        <p className="adminconsents-error" role="alert">Could not load the consent lists. Try again.</p>
      )}

      {fetchState === 'ok' && (
        <>
          <div className="adminconsents-card">
            <h2 className="adminconsents-card-title">
              Parents who have not answered ({counts.pending})
            </h2>
            {pending.length === 0 ? (
              <p className="adminconsents-empty">Every parent has answered.</p>
            ) : (
              <table className="adminconsents-table">
                <thead>
                  <tr>
                    <th scope="col">Pupil</th>
                    <th scope="col">Parent</th>
                    <th scope="col">Phone</th>
                    <th scope="col">Asked on</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((row) => (
                    <tr key={row.student_id}>
                      <PupilCell pupil={row} />
                      <td>{row.parent_name ?? 'No parent linked'}</td>
                      <td className="adminconsents-phone">{row.parent_phone ?? ''}</td>
                      <td>{shortDate(row.asked_at) ?? 'Never'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="adminconsents-card">
            <h2 className="adminconsents-card-title">
              Withdrawn or refused ({counts.withdrawn + counts.refused})
            </h2>
            {withdrawn.length === 0 ? (
              <p className="adminconsents-empty">None.</p>
            ) : (
              <table className="adminconsents-table">
                <thead>
                  <tr>
                    <th scope="col">Pupil</th>
                    <th scope="col">Parent</th>
                    <th scope="col">Withdrawn on</th>
                  </tr>
                </thead>
                <tbody>
                  {withdrawn.map((row) => (
                    <tr key={row.student_id}>
                      <PupilCell pupil={row} />
                      <td>{row.parent_name ?? 'No parent linked'}</td>
                      {/* F5: the label comes from the row's status word from
                          the route, never guessed from a null date. */}
                      <td>
                        {row.status === 'refused'
                          ? 'Refused'
                          : (shortDate(row.revoked_at)
                            ? `Withdrawn on ${shortDate(row.revoked_at)}`
                            : 'Withdrawn')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  );
}
