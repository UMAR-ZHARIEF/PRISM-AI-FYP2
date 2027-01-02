import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import Papa from 'papaparse';
import { useAuth } from '../contexts/AuthContext.jsx';
import { apiUrl } from '../lib/api';
import './AdminConsents.css';

// Timestamps from the route (decided_at, revoked_at) are ISO instants. The
// tables show the calendar date in the app's usual en-GB short form, or null
// when there is no date to show (a pupil whose parent has not answered).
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

// The route answers four lists: granted, refused, withdrawn and pending.
// While the back end still runs the previous build it answers { pending,
// withdrawn } where withdrawn mixes the refused pupils in, each row carrying
// its status word. Derive the same four lists either way so the page never
// breaks between the two deploys (the old answer has no granted data, so
// that card stays empty until the back end restarts).
function splitLists(body) {
  if (Array.isArray(body?.granted) || Array.isArray(body?.refused)) {
    return {
      granted: body.granted ?? [],
      refused: body.refused ?? [],
      withdrawn: body.withdrawn ?? [],
      pending: body.pending ?? [],
    };
  }
  const mixed = Array.isArray(body?.withdrawn) ? body.withdrawn : [];
  return {
    granted: [],
    refused: mixed.filter((row) => row.status === 'refused'),
    withdrawn: mixed.filter((row) => row.status !== 'refused'),
    pending: Array.isArray(body?.pending) ? body.pending : [],
  };
}

// One shared order for every card: year, then class, then name.
const byYearClassName = (a, b) => (a.year_num - b.year_num)
  || String(a.class_name ?? '').localeCompare(String(b.class_name ?? ''))
  || String(a.full_name ?? '').localeCompare(String(b.full_name ?? ''));

const YEARS = [1, 2, 3, 4, 5, 6];

const ANSWER_CARDS = [
  { key: 'yes', label: 'Said yes' },
  { key: 'no', label: 'Said no' },
  { key: 'pending', label: 'Not answered' },
];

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

  // Filter controls: search text, year ("" or "1" to "6") and class ("" or a
  // class name found for the chosen year).
  const [search, setSearch] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [classFilter, setClassFilter] = useState('');
  // Which answer card the chips narrow the page to. null means no chip is
  // selected and all three cards show; a chip key shows only that card.
  const [activeCard, setActiveCard] = useState(null);

  const lists = splitLists(consents);

  // Card 2 is refused and withdrawn together ("Said no"): every row keeps
  // the answer word from the list it came from, never guessed from a null
  // date (withdrawn = a yes that was revoked, refused = a no).
  const noRows = [
    ...lists.refused.map((row) => ({ ...row, answer: 'No' })),
    ...lists.withdrawn.map((row) => ({
      ...row,
      answer: shortDate(row.revoked_at) ? `Withdrawn on ${shortDate(row.revoked_at)}` : 'Withdrawn',
    })),
  ].sort(byYearClassName);

  // Classes found for the chosen year ("" = every year) across all pupils.
  const everyRow = [...lists.granted, ...lists.refused, ...lists.withdrawn, ...lists.pending];
  const wantedYear = yearFilter === '' ? null : Number(yearFilter);
  const classOptions = [...new Set(everyRow
    .filter((row) => wantedYear === null || row.year_num === wantedYear)
    .map((row) => row.class_name)
    .filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));

  function handleYearChange(value) {
    setYearFilter(value);
    // A class missing in the newly chosen year falls back to All classes.
    if (classFilter !== '') {
      const year = value === '' ? null : Number(value);
      const found = everyRow.some((row) => (year === null || row.year_num === year)
        && row.class_name === classFilter);
      if (!found) setClassFilter('');
    }
  }

  function clearFilters() {
    setSearch('');
    setYearFilter('');
    setClassFilter('');
    // Clear filters brings every card back: a pressed chip would otherwise
    // keep the other two cards out of view.
    setActiveCard(null);
  }

  // Pressing a chip narrows the page to that card; pressing the same chip
  // again releases it and all three cards show.
  function toggleCard(key) {
    setActiveCard((prev) => (prev === key ? null : key));
  }

  // Search matches case-insensitively on the pupil's name, the parent's name
  // and the phone, on top of the year and class picks.
  const needle = search.trim().toLowerCase();
  const filterActive = needle !== '' || yearFilter !== '' || classFilter !== '';
  const matches = (row) => {
    if (yearFilter !== '' && row.year_num !== wantedYear) return false;
    if (classFilter !== '' && row.class_name !== classFilter) return false;
    if (needle !== '') {
      const haystack = `${row.full_name ?? ''} ${row.parent_name ?? ''} ${row.parent_phone ?? ''}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  };
  const yesRows = lists.granted.filter(matches);
  const noFiltered = noRows.filter(matches);
  const pendingRows = lists.pending.filter(matches);
  // Card titles: the list total, or "x of y" while a filter is active.
  const countLabel = (filtered, total) => (filterActive ? `${filtered.length} of ${total.length}` : `${filtered.length}`);

  // Export all three filtered lists into one file. The leading List column
  // says which card each row came from; Answer carries the answered-on date
  // for the yes rows and the No/Withdrawn wording for the no rows, and is
  // blank for pupils who have not answered. The search, year and class
  // filters apply because these are exactly the arrays the tables render.
  const handleExportCsv = () => {
    const rowsFor = (listName, rows, answerFor) => rows.map((row) => ({
      'List': listName,
      'Pupil': row.full_name ?? '',
      'Year': row.year_num != null ? `Year ${row.year_num}` : '',
      'Class': row.class_name ?? '',
      'Parent': row.parent_name ?? '',
      'Phone': row.parent_phone ?? '',
      'Answer': answerFor(row),
    }));
    const csvData = [
      ...rowsFor('Said yes', yesRows, (row) => shortDate(row.decided_at) ?? ''),
      ...rowsFor('Said no', noFiltered, (row) => row.answer),
      ...rowsFor('Not answered', pendingRows, () => ''),
    ];
    if (csvData.length === 0) {
      return;
    }
    const csv = Papa.unparse(csvData);
    // Prepend a UTF-8 BOM so Excel opens it with the right encoding.
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `prism-ai-consents-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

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

      <div className="adminconsents-legend">
        <p>Yes: feeling readings and face registration are allowed.</p>
        <p>No or withdrawn: feeling readings stop.</p>
        <p>Not answered: attendance by camera continues on an earlier yes; feeling readings wait.</p>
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
          <div className="adminconsents-card adminconsents-filter-card">
            <div className="adminconsents-filters">
              <div className="adminconsents-filter-field">
                <label className="adminconsents-filter-label" htmlFor="adminconsents-search">Search</label>
                <input
                  id="adminconsents-search"
                  type="search"
                  className="adminconsents-search"
                  placeholder="Pupil, parent or phone"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <div className="adminconsents-filter-field">
                <label className="adminconsents-filter-label" htmlFor="adminconsents-year">Year</label>
                <select
                  id="adminconsents-year"
                  className="adminconsents-select"
                  value={yearFilter}
                  onChange={(e) => handleYearChange(e.target.value)}
                >
                  <option value="">All years</option>
                  {YEARS.map((y) => <option key={y} value={y}>Year {y}</option>)}
                </select>
              </div>
              <div className="adminconsents-filter-field">
                <label className="adminconsents-filter-label" htmlFor="adminconsents-class">Class</label>
                <select
                  id="adminconsents-class"
                  className="adminconsents-select"
                  value={classFilter}
                  onChange={(e) => setClassFilter(e.target.value)}
                >
                  <option value="">All classes</option>
                  {classOptions.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </div>
              <div className="adminconsents-card-buttons">
                {ANSWER_CARDS.map((card) => (
                  <button
                    key={card.key}
                    type="button"
                    className={`btn ${activeCard === card.key ? 'btn-primary' : 'btn-outline'}`}
                    aria-pressed={activeCard === card.key}
                    onClick={() => toggleCard(card.key)}
                  >
                    {card.label}
                  </button>
                ))}
                <button type="button" className="btn btn-outline" onClick={clearFilters}>
                  Clear filters
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={handleExportCsv}
                  disabled={fetchState !== 'ok' || yesRows.length + noFiltered.length + pendingRows.length === 0}
                  title="Download the consent lists as a CSV file"
                  aria-label="Export the consent lists as CSV"
                >
                  <Download size={16} /> Export CSV
                </button>
              </div>
            </div>
          </div>

          {(activeCard === null || activeCard === 'yes') && (
            <div className="adminconsents-card">
              <h2 className="adminconsents-card-title">
                Said yes ({countLabel(yesRows, lists.granted)})
              </h2>
              {yesRows.length === 0 ? (
                <p className="adminconsents-empty">{filterActive ? 'No pupils match these filters.' : 'None.'}</p>
              ) : (
                <div className="adminconsents-table-scroll">
                  <table className="adminconsents-table">
                    <thead>
                      <tr>
                        <th scope="col">Pupil</th>
                        <th scope="col">Parent</th>
                        <th scope="col">Phone</th>
                        <th scope="col">Answered on</th>
                      </tr>
                    </thead>
                    <tbody>
                      {yesRows.map((row) => (
                        <tr key={row.student_id}>
                          <PupilCell pupil={row} />
                          <td>{row.parent_name ?? 'No parent linked'}</td>
                          <td className="adminconsents-phone">{row.parent_phone ?? ''}</td>
                          <td>{shortDate(row.decided_at) ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {(activeCard === null || activeCard === 'no') && (
            <div className="adminconsents-card">
              <h2 className="adminconsents-card-title">
                Said no ({countLabel(noFiltered, noRows)})
              </h2>
              {noFiltered.length === 0 ? (
                <p className="adminconsents-empty">{filterActive ? 'No pupils match these filters.' : 'None.'}</p>
              ) : (
                <div className="adminconsents-table-scroll">
                  <table className="adminconsents-table">
                    <thead>
                      <tr>
                        <th scope="col">Pupil</th>
                        <th scope="col">Parent</th>
                        <th scope="col">Phone</th>
                        <th scope="col">Answer</th>
                      </tr>
                    </thead>
                    <tbody>
                      {noFiltered.map((row) => (
                        <tr key={row.student_id}>
                          <PupilCell pupil={row} />
                          <td>{row.parent_name ?? 'No parent linked'}</td>
                          <td className="adminconsents-phone">{row.parent_phone ?? ''}</td>
                          <td>{row.answer}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {(activeCard === null || activeCard === 'pending') && (
            <div className="adminconsents-card">
              <h2 className="adminconsents-card-title">
                Not answered ({countLabel(pendingRows, lists.pending)})
              </h2>
              {pendingRows.length === 0 ? (
                <p className="adminconsents-empty">{filterActive ? 'No pupils match these filters.' : 'Every parent has answered.'}</p>
              ) : (
                <div className="adminconsents-table-scroll">
                  <table className="adminconsents-table">
                    <thead>
                      <tr>
                        <th scope="col">Pupil</th>
                        <th scope="col">Parent</th>
                        <th scope="col">Phone</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingRows.map((row) => (
                        <tr key={row.student_id}>
                          <PupilCell pupil={row} />
                          <td>{row.parent_name ?? 'No parent linked'}</td>
                          <td className="adminconsents-phone">{row.parent_phone ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

        </>
      )}
    </div>
  );
}
