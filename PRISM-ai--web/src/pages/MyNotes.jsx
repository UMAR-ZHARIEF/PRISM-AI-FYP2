import { useMemo, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { Edit2, Trash2, Search, StickyNote } from 'lucide-react';
import useMyTeacherNotes from '../hooks/useMyTeacherNotes';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/Toast';
import { supabase } from '../lib/supabase';
import { SkeletonCard } from '../components/Skeleton';
import './MyNotes.css';

// "Tue, 29 December 2026" from a created_at timestamp, en-GB style so the
// spoken date matches the rest of the app. Unparseable timestamps render as
// an empty string instead of "Invalid Date".
function noteDate(iso) {
  const ts = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(ts)) return '';
  return new Date(ts).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

// "Year 1 Bestari" from the joined pupil row, same rule as
// AdminConsents.jsx: Year + year_num + the class section name, falling back
// to Year + year_num when the section name is missing.
function classLabel(pupil) {
  if (!pupil || pupil.year_num == null) return 'No class';
  return pupil.class_section && pupil.class_section.name
    ? `Year ${pupil.year_num} ${pupil.class_section.name}`
    : `Year ${pupil.year_num}`;
}

export default function MyNotes() {
  const { profile } = useAuth();
  const { data: notes, loading, error, refresh } = useMyTeacherNotes();
  const toast = useToast();

  // Filters: a search box over note text and pupil name, plus a class
  // filter. The default shows every class the teacher has written in.
  const [search, setSearch] = useState('');
  const [classFilter, setClassFilter] = useState('all');

  // Inline note edit/delete state, same shape as StudentProfile.jsx: authors
  // edit and delete their own notes (teacher_notes_update_own /
  // teacher_notes_delete_admin cover the author too).
  const [editingNoteId, setEditingNoteId] = useState(null);
  const [editNoteText, setEditNoteText] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [deletingNote, setDeletingNote] = useState(false);

  // One decorated row per note: spoken date, pupil link target and the
  // "Year 1 Bestari" label, ready for the list and both filters.
  const rows = useMemo(function decorateNotes() {
    return (notes || []).map(function decorate(note) {
      const pupil = note.student || null;
      return {
        id: note.id,
        body: note.body || '',
        date: noteDate(note.created_at),
        pupilId: pupil ? pupil.id : null,
        pupilName: pupil && pupil.full_name ? pupil.full_name : 'Pupil',
        className: classLabel(pupil),
      };
    });
  }, [notes]);

  // Class choices for the filter, alphabetical, built from the notes the
  // teacher actually wrote (so it never lists a class they never taught in).
  const classOptions = useMemo(function collectClasses() {
    const labels = new Set();
    rows.forEach(function collect(r) { labels.add(r.className); });
    return Array.from(labels).sort(function byLabel(a, b) {
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });
  }, [rows]);

  // Search over note text and pupil name, plus the class filter.
  const filtered = useMemo(function applyFilters() {
    const needle = search.trim().toLowerCase();
    return rows.filter(function matches(r) {
      if (classFilter !== 'all' && r.className !== classFilter) return false;
      if (!needle) return true;
      return r.body.toLowerCase().includes(needle)
        || r.pupilName.toLowerCase().includes(needle);
    });
  }, [rows, search, classFilter]);

  // Manual Attendance rule: an administrator who types the address by hand is
  // sent back with the role notice. The return sits after every hook so the
  // hook order never changes between renders.
  if (profile?.role !== 'teacher') {
    return <Navigate to="/dashboard?denied=1" replace />;
  }

  const startEditNote = (note) => {
    setEditingNoteId(note.id);
    setEditNoteText(note.body || '');
  };

  const cancelEditNote = () => {
    setEditingNoteId(null);
    setEditNoteText('');
  };

  // Same call as StudentProfile.jsx: update the body, report failure with a
  // toast, refresh the list on success.
  const handleSaveNoteEdit = async (note) => {
    const newBody = editNoteText.trim();
    if (!newBody || savingNote) return;
    setSavingNote(true);
    const { error: updateErr } = await supabase
      .from('teacher_notes')
      .update({ body: newBody })
      .eq('id', note.id);
    setSavingNote(false);
    if (updateErr) {
      if (toast) toast('Could not update note.', 'error');
      return;
    }
    cancelEditNote();
    refresh();
  };

  // Same call and confirm sentence as StudentProfile.jsx. An RLS-blocked
  // delete resolves with no error and zero affected rows, so the delete asks
  // for the deleted rows back (.select on the delete) and treats an empty
  // result as a failed delete instead of silently refreshing.
  const handleDeleteNote = async (note) => {
    if (deletingNote) return;
    if (!window.confirm('Delete this note? This cannot be undone.')) return;
    setDeletingNote(true);
    const { data: deletedRows, error: deleteErr } = await supabase
      .from('teacher_notes')
      .delete()
      .eq('id', note.id)
      .select('id');
    setDeletingNote(false);
    if (deleteErr || !deletedRows || deletedRows.length === 0) {
      if (deleteErr) console.error('MyNotes: note delete failed', deleteErr);
      if (toast) toast('Could not delete the note.', 'error');
      return;
    }
    refresh();
  };

  const countLine = filtered.length === 1 ? '1 note' : `${filtered.length} notes`;

  return (
    <div className="mynotes-page">
      <div className="page-header mynotes-header">
        <div>
          <h1>
            <span className="word b">My</span>{' '}
            <span className="word k">Notes</span>
          </h1>
          <p className="page-subtitle">Every note you have written about your pupils, newest first.</p>
        </div>
        <div className="mynotes-header-icon">
          <StickyNote size={32} />
        </div>
      </div>

      <div className="mynotes-toolbar card">
        <div className="mynotes-search">
          <Search size={16} />
          <input
            type="search"
            className="mynotes-search-input"
            placeholder="Search note text or pupil name"
            aria-label="Search note text or pupil name"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <label className="mynotes-class-filter">
          <span>Class</span>
          <select
            className="mynotes-class-select"
            value={classFilter}
            onChange={(e) => setClassFilter(e.target.value)}
          >
            <option value="all">All my classes</option>
            {classOptions.map((label) => (
              <option key={label} value={label}>{label}</option>
            ))}
          </select>
        </label>
        <p className="mynotes-count">{countLine}</p>
      </div>

      {loading ? (
        <div className="mynotes-list">
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
        </div>
      ) : error ? (
        <div className="mynotes-empty card">
          <p>Could not load your notes. Try again.</p>
          <button type="button" className="btn btn-outline mynotes-retry" onClick={refresh}>
            Retry
          </button>
        </div>
      ) : notes.length === 0 ? (
        <div className="mynotes-empty card">
          <p>You have not written a note yet.</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="mynotes-empty card">
          <p>No notes match your search.</p>
        </div>
      ) : (
        <div className="mynotes-list">
          {filtered.map((note) => {
            const isEditing = editingNoteId === note.id;
            return (
              <article key={note.id} className="mynotes-item card">
                <div className="mynotes-item-head">
                  <span className="mynotes-item-date">{note.date}</span>
                  <div className="mynotes-item-actions">
                    {!isEditing && (
                      <button
                        type="button"
                        className="mynotes-action"
                        onClick={() => startEditNote(note)}
                        disabled={savingNote || deletingNote}
                        title="Edit this note"
                      >
                        <Edit2 size={12} /> Edit
                      </button>
                    )}
                    <button
                      type="button"
                      className="mynotes-action mynotes-action-danger"
                      onClick={() => handleDeleteNote(note)}
                      disabled={savingNote || deletingNote}
                      title="Delete this note"
                    >
                      <Trash2 size={12} /> Delete
                    </button>
                  </div>
                </div>
                <p className="mynotes-item-meta">
                  {note.pupilId ? (
                    <Link
                      to={`/dashboard/students/${note.pupilId}`}
                      className="mynotes-pupil-link"
                    >
                      {note.pupilName}
                    </Link>
                  ) : (
                    <span className="mynotes-pupil">{note.pupilName}</span>
                  )}
                  <span className="mynotes-class-chip">{note.className}</span>
                </p>
                {isEditing ? (
                  <div className="mynotes-item-edit">
                    <textarea
                      className="mynotes-textarea"
                      value={editNoteText}
                      onChange={(e) => setEditNoteText(e.target.value)}
                      rows={3}
                      disabled={savingNote}
                      autoFocus
                    />
                    <div className="mynotes-edit-footer">
                      <button
                        type="button"
                        className="btn btn-outline mynotes-btn"
                        onClick={cancelEditNote}
                        disabled={savingNote}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn btn-green mynotes-btn"
                        onClick={() => handleSaveNoteEdit(note)}
                        disabled={!editNoteText.trim() || savingNote}
                      >
                        {savingNote ? 'Saving…' : 'Save'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="mynotes-item-body">{note.body}</p>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
