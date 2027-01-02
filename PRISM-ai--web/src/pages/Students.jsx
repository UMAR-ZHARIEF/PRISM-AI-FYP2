import { useState, useEffect, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Search, Plus, X, User, Grid3X3, List, CheckCircle, XCircle, Eye, Edit3, Trash2, ArrowUp, ArrowDown, Copy, Link2, UserPlus } from 'lucide-react';
import { classColors } from '../data/mockData';
import { useToast } from '../components/Toast';
import { useYear } from '../layouts/dashboardContexts';
import { useAuth } from '../contexts/AuthContext.jsx';
import Pagination from '../components/Pagination';
import useStudents from '../hooks/useStudents';
import useYears from '../hooks/useYears';
import useClassSections from '../hooks/useClassSections';
import useEnrolledFaces from '../hooks/useEnrolledFaces';
import { supabase } from '../lib/supabase';
import { attendanceRate } from '../lib/attendanceRate';
import { SkeletonCard } from '../components/Skeleton';
import './Students.css';

// students.gender is nullable (migration 0001, no NOT NULL): only real M/F
// values get a label; null/anything else renders as '—' (same contract as
// StudentProfile's gender card).
function genderLabel(genderInitial) {
  if (genderInitial === 'M') return 'Male';
  if (genderInitial === 'F') return 'Female';
  return '—';
}

export default function Students() {
  const toast = useToast();
  const { profile, session } = useAuth();
  const isAdmin = profile?.role === 'admin';
  const isTeacher = profile?.role === 'teacher';

  // Year context
  const yearCtx = useYear();
  const selectedYear = yearCtx?.selectedYear ?? null;

  const [search, setSearch] = useState('');
  const [filterClass, setFilterClass] = useState('all');
  const [filterFace, setFilterFace] = useState('all');
  const [filterYear, setFilterYear] = useState(selectedYear ? String(selectedYear) : 'all');
  const [showModal, setShowModal] = useState(false);
  const [viewMode, setViewMode] = useState('grid');
  const [selectedStudentId, setSelectedStudentId] = useState(null);

  // Pagination (D5: grid and table views share one page index and size)
  const [page, setPage] = useState(1);
  const PER_PAGE = 8;

  // Table sorting
  const [sortCol, setSortCol] = useState(null);
  const [sortDir, setSortDir] = useState('asc');

  // Add/Edit modal form fields (Supabase-shape now, not mock-shape)
  const [modalMode, setModalMode] = useState('add'); // 'add' | 'edit'
  const [editingStudentId, setEditingStudentId] = useState(null);
  const [formName, setFormName] = useState('');
  const [formStudentNumber, setFormStudentNumber] = useState('');
  const [formYear, setFormYear] = useState('');
  const [formClassSectionId, setFormClassSectionId] = useState('');
  const [formGender, setFormGender] = useState('male');
  const [formDob, setFormDob] = useState('');
  // Real photo upload (E4): photo_url stores the storage PATH
  // ("student-photos/<id>.jpg"), never a public link. formPhotoBlob is the
  // shrunk JPEG ready for upload, formPhotoPreview its object URL for the
  // in-form round avatar, formPhotoRemove the pending remove (edit form).
  const [formPhotoBlob, setFormPhotoBlob] = useState(null);
  const [formPhotoPreview, setFormPhotoPreview] = useState('');
  const [formPhotoRemove, setFormPhotoRemove] = useState(false);
  const [formPhotoError, setFormPhotoError] = useState('');
  const photoInputRef = useRef(null);
  // Signed one-hour links for pupils that have a photo, keyed by student id.
  // photo_url is a storage path, so an <img src> cannot load it directly.
  const [photoLinksByStudent, setPhotoLinksByStudent] = useState(new Map());
  const [parentMode, setParentMode] = useState('none');
  const [parentSearch, setParentSearch] = useState('');
  const [parentResults, setParentResults] = useState([]);
  const [parentSearchLoading, setParentSearchLoading] = useState(false);
  // True when the last parent search request failed (non-2xx or network
  // error), so the UI can say "search failed" instead of "no match".
  const [parentSearchError, setParentSearchError] = useState(false);
  // Bumped by the "Try again" button to re-run the same search query.
  const [parentSearchAttempt, setParentSearchAttempt] = useState(0);
  const [selectedParent, setSelectedParent] = useState(null);
  const [newParentName, setNewParentName] = useState('');
  const [newParentEmail, setNewParentEmail] = useState('');
  const [newParentPhone, setNewParentPhone] = useState('');
  const [parentRelationship, setParentRelationship] = useState('guardian');
  const [createdParentForLink, setCreatedParentForLink] = useState(null);
  const [studentSavedForLink, setStudentSavedForLink] = useState(null);
  const [parentLinkError, setParentLinkError] = useState('');
  const [parentLinkComplete, setParentLinkComplete] = useState(false);
  const [copyPasswordState, setCopyPasswordState] = useState('idle');
  const [errors, setErrors] = useState({});
  const [submitting, setSubmitting] = useState(false);

  // Delete confirmation state
  const [studentToDelete, setStudentToDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);

  // Unlink-parent confirmation state (edit form's linked-parent list)
  const [parentToUnlink, setParentToUnlink] = useState(null);
  const [unlinking, setUnlinking] = useState(false);

  // Real class sections for teacher scoping
  const { classSections: allMySections } = useClassSections();
  const teacherClassSections = useMemo(() => {
    if (!isTeacher) return [];
    return allMySections || [];
  }, [isTeacher, allMySections]);
  const teacherYears = useMemo(() => {
    return Array.from(new Set(teacherClassSections.map(s => s.year_num)));
  }, [teacherClassSections]);
  const teacherClassName = teacherClassSections.map(s => `Year ${s.year_num} ${s.name}`).join(', ');

  // Sync filterYear when global selectedYear changes, during render via the
  // guarded state-mirror pattern instead of an effect (per
  // react-hooks/set-state-in-effect).
  const [prevSelectedYear, setPrevSelectedYear] = useState(selectedYear);
  if (prevSelectedYear !== selectedYear) {
    setPrevSelectedYear(selectedYear);
    if (isTeacher && teacherYears.length > 0) {
      if (selectedYear && teacherYears.includes(selectedYear)) {
        setFilterYear(String(selectedYear));
      } else {
        setFilterYear('all');
      }
    } else {
      setFilterYear(selectedYear ? String(selectedYear) : 'all');
    }
  }

  // Load students from Supabase. When filterYear === 'all', pass undefined so the hook returns all years.
  const hookYear = filterYear === 'all' ? undefined : Number(filterYear);
  const { students: dbStudents, loading, error, refresh } = useStudents({ year: hookYear });

  // Parent contacts for the currently scoped students, keyed by student_id.
  // Single batched query (same join StudentProfile uses); primary parent wins.
  const [parentsByStudent, setParentsByStudent] = useState(new Map());

  // Attendance rate per student over all recorded attendance, keyed by
  // student_id. No date floor: a rolling window (e.g. last 30 days) reads as
  // '—' whenever the school's records sit older than the window, which is
  // exactly the demo/term-break case.
  const [ratesByStudent, setRatesByStudent] = useState(new Map());

  useEffect(function fetchParents() {
    const ids = (dbStudents || []).map(row => row.id);
    if (ids.length === 0) {
      // No-op reset deletion (per react-hooks/set-state-in-effect): with no
      // students scoped, nothing renders rows to look up, so the map is never
      // read here; the next successful fetch replaces it wholesale anyway.
      return undefined;
    }

    let cancelled = false;
    supabase
      .from('parent_students')
      .select('student_id, parent_id, is_primary, relationship, parent:profiles(full_name, phone)')
      .in('student_id', ids)
      .order('is_primary', { ascending: false })
      .order('parent_id')
      .then(function handleResult({ data, error: queryError }) {
        if (cancelled) return;
        if (queryError) {
          console.error('Students: failed to load parent contacts', queryError);
          setParentsByStudent(new Map());
          return;
        }
        const map = new Map();
        for (const link of data || []) {
          if (!map.has(link.student_id)) map.set(link.student_id, []);
          map.get(link.student_id).push({
            id: link.parent_id,
            name: link.parent?.full_name || '',
            phone: link.parent?.phone || '',
            relationship: link.relationship || 'guardian',
            isPrimary: Boolean(link.is_primary),
          });
        }
        setParentsByStudent(map);
      });

    return function cleanup() { cancelled = true; };
  }, [dbStudents]);

  useEffect(function fetchAttendanceRates() {
    const ids = (dbStudents || []).map(row => row.id);
    if (ids.length === 0) {
      // No-op reset deletion (per react-hooks/set-state-in-effect): with no
      // students scoped, nothing renders rows to look up, so the map is never
      // read here; the next successful fetch replaces it wholesale anyway.
      return undefined;
    }

    let cancelled = false;

    supabase
      .from('attendance_records')
      .select('student_id, status')
      .in('student_id', ids)
      .then(function handleResult({ data, error: queryError }) {
        if (cancelled) return;
        if (queryError) {
          console.error('Students: failed to load attendance rates', queryError);
          setRatesByStudent(new Map());
          return;
        }
        const rowsByStudent = new Map();
        for (const record of data || []) {
          const list = rowsByStudent.get(record.student_id) || [];
          list.push(record);
          rowsByStudent.set(record.student_id, list);
        }
        const map = new Map();
        for (const [studentId, rows] of rowsByStudent) {
          map.set(studentId, attendanceRate(rows));
        }
        setRatesByStudent(map);
      });

    return function cleanup() { cancelled = true; };
  }, [dbStudents]);

  // Signed URLs for pupil photos: photo_url stores the storage path, so the
  // page asks the Express route POST /api/student-photos/links to mint
  // one-hour signed links with the service-role key. One batched call per
  // pupils load; a missing or failed link falls back to the initials avatar.
  useEffect(function fetchPhotoLinks() {
    const withPhoto = (dbStudents || []).filter(row => row.photo_url).map(row => row.id);
    if (withPhoto.length === 0) {
      setPhotoLinksByStudent(new Map());
      return undefined;
    }
    let cancelled = false;
    fetch('/api/student-photos/links', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
      },
      body: JSON.stringify({ ids: withPhoto }),
    })
      .then(async function handleResponse(response) {
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        const result = await response.json();
        if (cancelled) return;
        setPhotoLinksByStudent(new Map(Object.entries(result?.links || {})));
      })
      .catch(function handleError(err) {
        if (cancelled) return;
        console.warn('Students: photo link lookup failed', err);
        setPhotoLinksByStudent(new Map());
      });
    return function cleanup() { cancelled = true; };
  }, [dbStudents, session?.access_token]);

  // Lookups for the form (years to pick from, class sections filtered by year)
  const { years: yearOptions } = useYears();
  const formYearNumber = formYear === '' ? undefined : Number(formYear);
  const { classSections: formClassOptions } = useClassSections({ year: formYearNumber });

  useEffect(() => {
    const query = parentSearch.trim();
    if (parentMode !== 'existing' || query.length < 2) {
      setParentResults([]);
      setParentSearchLoading(false);
      setParentSearchError(false);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setParentSearchLoading(true);
      setParentSearchError(false);
      try {
        const token = session?.access_token;
        const response = await fetch(`/api/admin/parents/search?q=${encodeURIComponent(query)}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!response.ok) {
          // 401/403/500 etc. are failures, not an empty result set.
          if (!cancelled) {
            console.warn('Students: parent lookup failed', response.status);
            setParentResults([]);
            setParentSearchError(true);
          }
          return;
        }
        const result = await response.json();
        if (!cancelled) setParentResults(Array.isArray(result) ? result : []);
      } catch (error) {
        if (!cancelled) {
          console.warn('Students: parent lookup failed', error);
          setParentResults([]);
          setParentSearchError(true);
        }
      } finally {
        if (!cancelled) setParentSearchLoading(false);
      }
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [parentMode, parentSearch, parentSearchAttempt, session?.access_token]);

  // Real class sections scoped to the active year filter: drives the Classes stat and the class filter.
  const filterYearNumber = filterYear === 'all' ? undefined : Number(filterYear);
  const { classSections: filterClassSections } = useClassSections({ year: filterYearNumber });

  // Real face-enrollment status from the AI bridge (shared hook, polls every 30s).
  // loading/error tell us whether the set is authoritative: while the Express
  // bridge is down (error) or the first fetch is still in flight (loading), a
  // missing name does NOT mean "not registered", so badges show an unknown
  // state instead of a false negative.
  const { isEnrolled, loading: facesLoading, error: facesError } = useEnrolledFaces();
  const facesKnown = !facesLoading && !facesError;

  // Normalize DB rows into the legacy UI shape so the rest of this page can render unchanged.
  // Parent contacts and attendance rates come from the batched lookups above; profiles has no
  // email column, so no parentEmail is surfaced.
  const students = useMemo(() => (dbStudents || []).map(row => {
    // Derive age from dob (same pattern as StudentProfile).
    let age = null;
    if (row.dob) {
      const dob = new Date(row.dob);
      if (!Number.isNaN(dob.getTime())) {
        const ref = new Date();
        age = ref.getFullYear() - dob.getFullYear();
        const m = ref.getMonth() - dob.getMonth();
        if (m < 0 || (m === 0 && ref.getDate() < dob.getDate())) age--;
      }
    }
    const parents = parentsByStudent.get(row.id) || [];
    const parent = parents.find(item => item.isPrimary) || parents[0] || null;
    const rateStats = ratesByStudent.get(row.id) || null;
    // gender is nullable in students (migration 0001) — pass the DB value
    // through instead of guessing: only M* → 'M', F* → 'F', null stays null
    // and renders as '—' via genderLabel.
    const genderInitial = (row.gender || '').trim().toUpperCase();
    return {
      id: row.id,
      studentNumber: row.student_number || '',
      name: row.full_name || '',
      year: row.year_num,
      class: row.class_section?.name || '',
      classId: row.class_section_id,
      classColor: row.class_section?.color || classColors[row.class_section?.name] || null,
      gender: genderInitial.startsWith('M') ? 'M' : genderInitial.startsWith('F') ? 'F' : null,
      rawGender: row.gender || null,
      dob: row.dob || null,
      age,
      photoUrl: row.photo_url || null,
      photoSrc: photoLinksByStudent.get(row.id) || null,
      attendanceRate: rateStats ? rateStats.rate : null,
      attendanceStats: rateStats,
      faceRegistered: isEnrolled(row),
      parent: parent?.name || '',
      parentPhone: parent?.phone || '',
      parentId: parent?.id || '',
      parentCount: parents.length,
      parentLinks: parents,
    };
  }), [dbStudents, isEnrolled, parentsByStudent, ratesByStudent, photoLinksByStudent]);

  // Quick-view modal: keep only the pupil's id, so the modal reads the current
  // mapped row each render and shows the attendance figures as soon as their
  // fetch lands, and closes by itself if the pupil leaves the list.
  const selectedStudent = selectedStudentId ? students.find(s => s.id === selectedStudentId) || null : null;

  const filtered = students.filter(s => {
    const matchYear = filterYear === 'all' || s.year === Number(filterYear);
    const matchSearch = s.name.toLowerCase().includes(search.toLowerCase());
    const matchClass = filterClass === 'all' || s.class === filterClass;
    const matchFace = filterFace === 'all' || (filterFace === 'registered' ? s.faceRegistered : !s.faceRegistered);
    return matchYear && matchSearch && matchClass && matchFace;
  });

  // Reset page to 1 when search/filters change, during render via the
  // guarded state-mirror pattern instead of an effect (per
  // react-hooks/set-state-in-effect). On mount page is already 1, matching
  // the old effect's no-op first run.
  // Reset page to 1 when search/filters/view mode change, during render via
  // the guarded state-mirror pattern instead of an effect (per
  // react-hooks/set-state-in-effect). On mount page is already 1, matching
  // the old effect's no-op first run. viewMode is included so each view
  // starts from page 1 (D5) instead of inheriting the other view's page.
  const [pageKey, setPageKey] = useState({ search, filterClass, filterFace, filterYear, viewMode });
  if (
    pageKey.search !== search ||
    pageKey.filterClass !== filterClass ||
    pageKey.filterFace !== filterFace ||
    pageKey.filterYear !== filterYear ||
    pageKey.viewMode !== viewMode
  ) {
    setPageKey({ search, filterClass, filterFace, filterYear, viewMode });
    setPage(1);
  }

  // Sort filtered data for table view
  const sorted = useMemo(() => {
    if (!sortCol) return filtered;
    const arr = [...filtered];
    arr.sort((a, b) => {
      let valA = a[sortCol];
      let valB = b[sortCol];
      if (typeof valA === 'string') {
        valA = valA.toLowerCase();
        valB = valB.toLowerCase();
      }
      if (valA < valB) return sortDir === 'asc' ? -1 : 1;
      if (valA > valB) return sortDir === 'asc' ? 1 : -1;
      return 0;
    });
    return arr;
  }, [filtered, sortCol, sortDir]);

  // Paginate sorted data for table view
  const paged = sorted.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  // Grid view pagination (D5): same page size, shared page index. gridPage is
  // clamped so a stale index (data shrank after a delete) can never slice an
  // empty page out of the middle of the grid.
  const gridTotalPages = Math.max(1, Math.ceil(filtered.length / PER_PAGE));
  const gridPage = Math.min(page, gridTotalPages);
  const gridPaged = filtered.slice((gridPage - 1) * PER_PAGE, gridPage * PER_PAGE);

  const handleSort = (col) => {
    if (sortCol === col) {
      setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortCol(col);
      setSortDir('asc');
    }
    setPage(1);
  };

  const renderSortIcon = (col) => {
    if (sortCol !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />;
  };

  // Stats based on year-filtered students
  const yearStudents = filterYear === 'all' ? students : students.filter(s => s.year === Number(filterYear));
  const faceRegistered = yearStudents.filter(s => s.faceRegistered).length;
  const ratedStudents = yearStudents.filter(s => typeof s.attendanceRate === 'number');
  const avgRate = ratedStudents.length > 0 ? Math.round(ratedStudents.reduce((sum, s) => sum + s.attendanceRate, 0) / ratedStudents.length) : null;

  const resetForm = () => {
    setFormName('');
    setFormStudentNumber('');
    setFormYear('');
    setFormClassSectionId('');
    setFormGender('male');
    setFormDob('');
    setFormPhotoBlob(null);
    setFormPhotoPreview('');
    setFormPhotoRemove(false);
    setFormPhotoError('');
    setParentMode('none');
    setParentSearch('');
    setParentResults([]);
    setParentSearchLoading(false);
    setParentSearchError(false);
    setSelectedParent(null);
    setNewParentName('');
    setNewParentEmail('');
    setNewParentPhone('');
    setParentRelationship('guardian');
    setCreatedParentForLink(null);
    setStudentSavedForLink(null);
    setParentLinkError('');
    setParentLinkComplete(false);
    setCopyPasswordState('idle');
    setErrors({});
    setSubmitting(false);
    setEditingStudentId(null);
  };

  const handleOpenAdd = () => {
    if (!isAdmin) return;
    resetForm();
    setModalMode('add');
    // Sensible suggested student number; admin can override.
    setFormStudentNumber('PRISM-' + Date.now().toString(36).toUpperCase());
    setShowModal(true);
  };

  const handleOpenEdit = (s) => {
    if (!isAdmin) return;
    resetForm();
    setModalMode('edit');
    setEditingStudentId(s.id);
    setFormName(s.name || '');
    setFormStudentNumber(s.studentNumber || '');
    setFormYear(s.year ? String(s.year) : '');
    setFormClassSectionId(s.classId || '');
    setFormGender((s.rawGender || 'male').toLowerCase().startsWith('f') ? 'female' : 'male');
    setFormDob(s.dob || '');
    setFormPhotoRemove(false);
    setFormPhotoError('');
    setShowModal(true);
  };

  const handleCloseModal = () => {
    if (submitting) return;
    setShowModal(false);
    resetForm();
  };

  const validate = () => {
    const next = {};
    if (!formName.trim()) next.name = 'Name is required';
    if (modalMode === 'add' && !formStudentNumber.trim()) next.studentNumber = 'Student number is required';
    if (!formYear) next.year = 'Year is required';
    if (!formClassSectionId) next.classSectionId = 'Class is required';
    if (parentMode === 'existing' && !selectedParent?.id) next.parent = 'Select a parent account from the search results';
    if (parentMode === 'create') {
      if (!newParentName.trim()) next.parentName = 'Parent name is required';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newParentEmail.trim())) next.parentEmail = 'Enter a valid parent email';
    }
    return next;
  };

  const getAdminHeaders = () => ({
    'Content-Type': 'application/json',
    ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
  });

  // Shrink the chosen picture on a canvas so the longest side is at most 600
  // pixels and encode it as JPEG quality 85, keeping pupil photos small and
  // uniform whatever the camera produced.
  const shrinkPhoto = (file) => new Promise((resolve, reject) => {
    const sourceUrl = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(sourceUrl);
      const scale = Math.min(1, 600 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (blob) resolve(blob); else reject(new Error('Could not process the picture'));
      }, 'image/jpeg', 0.85);
    };
    image.onerror = () => {
      URL.revokeObjectURL(sourceUrl);
      reject(new Error('Could not read the picture'));
    };
    image.src = sourceUrl;
  });

  const handlePhotoChosen = async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setFormPhotoError('Choose a JPEG, PNG or WebP picture');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      setFormPhotoError('That file is too large (8 MB at most)');
      return;
    }
    setFormPhotoError('');
    try {
      const blob = await shrinkPhoto(file);
      setFormPhotoBlob(blob);
      setFormPhotoRemove(false);
      if (formPhotoPreview) URL.revokeObjectURL(formPhotoPreview);
      setFormPhotoPreview(URL.createObjectURL(blob));
    } catch (err) {
      console.warn('Students: photo processing failed', err);
      setFormPhotoError('Could not process that picture. Try another file.');
    }
  };

  // Marks the photo for removal; the object is deleted and photo_url cleared
  // only when Save is pressed.
  const handleRemovePhotoClick = () => {
    if (formPhotoPreview) URL.revokeObjectURL(formPhotoPreview);
    setFormPhotoPreview('');
    setFormPhotoBlob(null);
    setFormPhotoRemove(true);
  };

  // Upload the shrunk JPEG to the private bucket at "<student id>.jpg"
  // (upsert replaces any earlier photo at the same path), then point the
  // pupil's photo_url at the storage path, never a public link.
  const uploadStudentPhoto = async (studentId) => {
    const path = `student-photos/${studentId}.jpg`;
    const { error: uploadError } = await supabase.storage
      .from('student-photos')
      .upload(path, formPhotoBlob, { upsert: true, contentType: 'image/jpeg' });
    if (uploadError) {
      console.error('Students: photo upload failed', uploadError);
      return uploadError.message || 'Could not upload the photo';
    }
    const { error: updateError } = await supabase
      .from('students')
      .update({ photo_url: path })
      .eq('id', studentId);
    if (updateError) {
      console.error('Students: photo path save failed', updateError);
      return updateError.message || 'Could not link the photo to the student';
    }
    return null;
  };

  // Delete the stored photo object and clear photo_url (edit form's
  // "Remove photo", applied on Save).
  const removeStudentPhoto = async (studentId) => {
    const { error: removeError } = await supabase.storage
      .from('student-photos')
      .remove([`student-photos/${studentId}.jpg`]);
    if (removeError) {
      console.error('Students: photo delete failed', removeError);
      return removeError.message || 'Could not delete the photo';
    }
    const { error: updateError } = await supabase
      .from('students')
      .update({ photo_url: null })
      .eq('id', studentId);
    if (updateError) {
      console.error('Students: photo clear failed', updateError);
      return updateError.message || 'Could not clear the photo';
    }
    return null;
  };

  const handleSubmitStudent = async () => {
    if (parentLinkComplete) {
      setShowModal(false);
      resetForm();
      return;
    }
    const next = validate();
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    if (!session?.access_token) {
      toast('Your session expired. Sign in again before saving.', 'error');
      return;
    }

    setSubmitting(true);
    setParentLinkError('');
    try {
      let studentId = modalMode === 'edit' ? editingStudentId : studentSavedForLink?.id;
      if (!studentId) {
        const payload = {
          student_number: formStudentNumber.trim(),
          full_name: formName.trim(),
          year_num: Number(formYear),
          class_section_id: formClassSectionId,
          gender: formGender,
          dob: formDob || null,
        };
        const { data, error: insertError } = await supabase.from('students').insert(payload).select('id').single();
        if (insertError) {
          console.error('Students: insert failed', insertError);
          toast(insertError.message || 'Could not add student', 'error');
          return;
        }
        studentId = data.id;
        if (formPhotoBlob) {
          const photoError = await uploadStudentPhoto(studentId);
          if (photoError) {
            toast(photoError, 'error');
            return;
          }
        }
        setStudentSavedForLink({ id: studentId, name: payload.full_name });
        refresh();
      } else {
        // Edit mode, or an add-mode retry after the student row was already
        // inserted (studentSavedForLink): either way, persist the current
        // form values so corrections made before "Retry Parent Link" are not
        // silently dropped. Same update path/columns as edit mode, so the
        // same students UPDATE RLS policy applies. student_number is excluded
        // here exactly as in edit mode (its input is locked once saved).
        const payload = {
          full_name: formName.trim(),
          year_num: Number(formYear),
          class_section_id: formClassSectionId,
          gender: formGender,
          dob: formDob || null,
        };
        const { error: updateError } = await supabase.from('students').update(payload).eq('id', studentId);
        if (updateError) {
          console.error('Students: update failed', updateError);
          toast(updateError.message || 'Could not save changes', 'error');
          return;
        }
        const photoError = formPhotoRemove
          ? await removeStudentPhoto(studentId)
          : (formPhotoBlob ? await uploadStudentPhoto(studentId) : null);
        if (photoError) {
          toast(photoError, 'error');
          return;
        }
        if (modalMode !== 'edit') setStudentSavedForLink({ id: studentId, name: payload.full_name });
        refresh();
      }

      if (parentMode === 'none') {
        toast(modalMode === 'edit' ? 'Student updated' : `Added ${formName.trim()}`, 'success');
        setShowModal(false);
        resetForm();
        return;
      }

      let parentAccount = parentMode === 'existing' ? selectedParent : createdParentForLink;
      if (parentMode === 'create' && !parentAccount?.id) {
        const response = await fetch('/api/admin/users', {
          method: 'POST',
          headers: getAdminHeaders(),
          body: JSON.stringify({
            email: newParentEmail.trim(), full_name: newParentName.trim(), role: 'parent',
            ...(newParentPhone.trim() ? { phone: newParentPhone.trim() } : {}),
          }),
        });
        const created = await response.json().catch(() => ({}));
        if (!response.ok) {
          setParentLinkError(response.status === 409
            ? 'An account already uses this email. Choose Link Existing Parent and search for that account.'
            : created.error || 'Could not create the parent account. The student record is saved; correct the details and retry.');
          return;
        }
        if (!created.id) {
          setParentLinkError('Parent account was created without a usable account ID. Search for the email before retrying.');
          return;
        }
        parentAccount = { id: created.id, email: created.email, full_name: created.full_name, phone: newParentPhone.trim(), temporary_password: created.temporary_password || null };
        setCreatedParentForLink(parentAccount);
        setParentMode('existing');
        setSelectedParent(parentAccount);
        setParentSearch(parentAccount.full_name || parentAccount.email);
      }

      const linkResponse = await fetch(`/api/admin/students/${encodeURIComponent(studentId)}/parents`, {
        method: 'POST',
        headers: getAdminHeaders(),
        body: JSON.stringify({ parent_id: parentAccount.id, relationship: parentRelationship }),
      });
      if (!linkResponse.ok) {
        const detail = await linkResponse.json().catch(() => ({}));
        setParentLinkError(`Student is saved. Parent linking failed; retry without creating another student. ${detail.error || `Request failed (${linkResponse.status})`}`);
        return;
      }
      setParentLinkComplete(true);
      refresh();
      toast('Student and parent link saved', 'success');
    } catch (err) {
      console.error('Students: registration submit failed', err);
      setParentLinkError(`Student details are saved if creation already completed. You can retry parent linking without adding another student. ${err.message || ''}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyTemporaryPassword = async () => {
    if (!createdParentForLink?.temporary_password) return;
    try {
      await navigator.clipboard.writeText(createdParentForLink.temporary_password);
      setCopyPasswordState('copied');
    } catch {
      setCopyPasswordState('failed');
    }
  };

  const handleOpenDelete = (s) => {
    if (!isAdmin) return;
    setStudentToDelete(s);
  };

  const handleCancelDelete = () => {
    if (deleting) return;
    setStudentToDelete(null);
  };

  // Unlink a parent from the student being edited. The route is the admin
  // DELETE /api/admin/students/:studentId/parents/:parentId; on success the
  // row leaves the page-level parent map at once and refresh() lets the
  // batched parent-contacts effect confirm from the database.
  const handleCancelUnlink = () => {
    if (unlinking) return;
    setParentToUnlink(null);
  };

  const handleConfirmUnlink = async () => {
    if (!parentToUnlink || !editingStudentId) return;
    if (!session?.access_token) {
      toast('Your session expired. Sign in again before saving.', 'error');
      return;
    }
    setUnlinking(true);
    try {
      const response = await fetch(`/api/admin/students/${encodeURIComponent(editingStudentId)}/parents/${encodeURIComponent(parentToUnlink.id)}`, {
        method: 'DELETE',
        headers: getAdminHeaders(),
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        toast(detail.error || `Could not unlink the parent. Request failed (${response.status})`, 'error');
        setUnlinking(false);
        setParentToUnlink(null);
        return;
      }
      setParentsByStudent(previous => {
        const next = new Map(previous);
        next.set(editingStudentId, (next.get(editingStudentId) || []).filter(link => link.id !== parentToUnlink.id));
        return next;
      });
      toast(`Unlinked ${parentToUnlink.name || 'parent'} from ${formName.trim()}`, 'success');
      setUnlinking(false);
      setParentToUnlink(null);
      refresh();
    } catch (err) {
      console.error('Students: parent unlink failed', err);
      toast('Something went wrong. Please try again.', 'error');
      setUnlinking(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!studentToDelete) return;
    setDeleting(true);
    try {
      // Delete the stored photo object first (best effort): the pupil row is
      // about to disappear, so its photo path would otherwise be unreachable
      // garbage in the private bucket.
      if (studentToDelete.photoUrl) {
        const { error: photoRemoveError } = await supabase.storage
          .from('student-photos')
          .remove([studentToDelete.photoUrl]);
        if (photoRemoveError) {
          console.warn('Students: photo cleanup on delete failed', photoRemoveError);
        }
      }
      const { error: deleteError } = await supabase
        .from('students')
        .delete()
        .eq('id', studentToDelete.id);
      if (deleteError) {
        console.error('Students: delete failed', deleteError);
        toast(deleteError.message || 'Could not delete student', 'error');
        setDeleting(false);
        return;
      }
      toast(`Deleted ${studentToDelete.name}`, 'success');
      setStudentToDelete(null);
      setDeleting(false);
      refresh();
    } catch (err) {
      console.error('Students: delete failed', err);
      toast('Something went wrong. Please try again.', 'error');
      setDeleting(false);
    }
  };

  return (
    <div className="students-page">
      <div className="page-header students-header">
        <div className="students-header-text">
          <h1>
            <span className="word k">Student</span>{' '}
            <span className="word y">Management</span>
            {isTeacher && teacherClassName ? (
              <span className="year-badge">
                {teacherClassSections.length > 1 ? `Classes (${teacherClassSections.length}): ${teacherClassName}` : `Class: ${teacherClassName}`}
              </span>
            ) : selectedYear ? (
              <span className="year-badge">Year {selectedYear}</span>
            ) : (
              <span className="year-badge year-badge-all">All Years</span>
            )}
          </h1>
        </div>
        <div className="header-actions">
          {isAdmin && (
            <button className="btn btn-primary" onClick={handleOpenAdd}>
              <Plus size={16} /> Add Student
            </button>
          )}
        </div>
      </div>

      {/* STATS */}
      <div className="grid-4 mb-24">
        <div className="stat-card">
          <div className="icon-box" style={{ background: '#DBEAFE' }}><User size={22} color="var(--primary)" /></div>
          <div className="stat-info"><h3>{yearStudents.length}</h3><p>Total Students</p></div>
        </div>
        <div className="stat-card">
          <div className="icon-box" style={{ background: '#DCFCE7' }}><CheckCircle size={22} color="var(--success)" /></div>
          <div className="stat-info"><h3>{faceRegistered}</h3><p>Face Registered</p></div>
        </div>
        <div className="stat-card">
          <div className="icon-box" style={{ background: '#DBEAFE' }}><Eye size={22} color="var(--info)" /></div>
          <div className="stat-info"><h3>{avgRate == null ? '—' : `${avgRate}%`}</h3><p>Avg Attendance</p></div>
        </div>
        <div className="stat-card">
          <div className="icon-box" style={{ background: '#FEF3C7' }}><Grid3X3 size={22} color="var(--warning)" /></div>
          <div className="stat-info"><h3>{filterClassSections.length}</h3><p>Classes</p></div>
        </div>
      </div>

      {/* TOOLBAR */}
      <div className="card mb-24">
        <div className="students-toolbar">
          <div className="search-wrapper">
            <Search size={16} className="search-icon" />
            <input className="search-input search-input-padded" placeholder="Search student..." value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          <div className="toolbar-filters">
            {(!isTeacher || teacherClassSections.length > 1) && (
              <select className="search-input filter-class" value={filterClass} onChange={e => setFilterClass(e.target.value)}>
                <option value="all">{isTeacher ? 'All My Classes' : 'All Classes'}</option>
                {filterClassSections.map(c => <option key={c.id} value={c.name}>{!selectedYear && c.year_num ? `Y${c.year_num} ` : ''}{c.name}</option>)}
              </select>
            )}
            {!isTeacher && (
              <select className="search-input filter-face" value={filterYear} onChange={e => setFilterYear(e.target.value)}>
                <option value="all">All Years</option>
                {yearOptions.map(y => <option key={y.year_num} value={y.year_num}>Year {y.year_num}</option>)}
              </select>
            )}
            <select className="search-input filter-face" value={filterFace} onChange={e => setFilterFace(e.target.value)}>
              <option value="all">All Face Status</option>
              <option value="registered">Registered</option>
              <option value="not">Not Registered</option>
            </select>
            <button className={`btn btn-icon student-view-toggle ${viewMode === 'grid' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setViewMode('grid')} aria-label="Grid view" aria-pressed={viewMode === 'grid'}><Grid3X3 size={16} /></button>
            <button className={`btn btn-icon student-view-toggle ${viewMode === 'table' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setViewMode('table')} aria-label="List view" aria-pressed={viewMode === 'table'}><List size={16} /></button>
          </div>
        </div>
      </div>

      {/* LOADING STATE */}
      {loading ? (
        <div className="students-grid">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="student-card students-skeleton-card">
              <SkeletonCard />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="card students-error-state" style={{ textAlign: 'center', padding: '60px 20px' }}>
          <p className="students-error-headline">Could not load students.</p>
          <p className="students-error-hint">{error.message || 'Try refreshing the page.'}</p>
        </div>
      ) : filtered.length === 0 ? (
        /* EMPTY STATE */
        <div className="card" style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--text-light)' }}>
          <p>No students match your search or filter.</p>
        </div>
      ) : viewMode === 'grid' ? (
        /* GRID VIEW — paper polaroids (D5: paginated like the table view) */
        <>
        <div className="students-grid">
          {gridPaged.map((s, index) => {
            const colors = ['r', 'y', 'b', 'g', 'o'];
            const tapeSpots = ['tl', 'tr', 'br', 'bl'];
            const avatarColor = colors[index % colors.length];
            const tapeSpot = tapeSpots[index % tapeSpots.length];
            const initials = (s.name || '').split(' ').map(n => n[0]).join('').slice(0, 2);
            const hasRate = typeof s.attendanceRate === 'number';
            return (
              <div key={s.id} className="student-card">
                <span className={`tape ${tapeSpot}`} />
                {s.photoSrc ? (
                  <img src={s.photoSrc} alt={s.name} className={`student-avatar-lg avatar ${avatarColor}`} />
                ) : (
                  <div className={`student-avatar-lg avatar ${avatarColor}`}>{initials}</div>
                )}
                <h3 className="student-name"><Link to={`/dashboard/students/${s.id}`} className="pencil-link">{s.name}</Link></h3>
                <p className="student-meta mono">Year {s.year} &middot; {s.class} &middot; Age {s.age ?? '—'} &middot; {genderLabel(s.gender)}</p>
                <div className="student-pill-row">
                  {s.faceRegistered ? (
                    <span className="badge badge-info"><CheckCircle size={12} /> Face Registered</span>
                  ) : !facesKnown ? (
                    // Bridge unreachable or first fetch in flight — "not in the
                    // set" is not evidence of "not registered".
                    <span className="badge badge-yellow">Face Unknown</span>
                  ) : (
                    <span className="badge badge-absent"><XCircle size={12} /> Not Registered</span>
                  )}
                </div>
                <div className="student-attendance-block">
                  <span className="accent attendance-kicker">Attendance</span>
                  <strong className="attendance-num">{hasRate ? s.attendanceRate : '—'}{hasRate && <span className="attendance-pct">%</span>}</strong>
                  <div className="attendance-track">
                    <div className="attendance-fill" style={{ width: hasRate ? `${s.attendanceRate}%` : '0%', background: hasRate ? (s.attendanceRate >= 90 ? 'var(--green)' : s.attendanceRate >= 80 ? 'var(--yellow)' : 'var(--red)') : 'var(--text-light)' }} />
                  </div>
                </div>
                <p className="student-parent">Parent: {s.parent || '—'}</p>
                <div className="student-actions">
                  <button className="btn btn-outline btn-sm-grid" onClick={() => setSelectedStudentId(s.id)}><Eye size={14} /> View</button>
                  {isAdmin && (
                    <>
                      <button className="btn btn-warm btn-sm-grid" onClick={() => handleOpenEdit(s)}><Edit3 size={14} /> Edit</button>
                      <button className="btn btn-danger btn-sm-grid" onClick={() => handleOpenDelete(s)}><Trash2 size={14} /> Delete</button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <Pagination currentPage={gridPage} totalPages={gridTotalPages} onPageChange={setPage} />
        </>
      ) : (
        /* TABLE VIEW (D13: scroll wrapper keeps every column reachable) */
        <>
          <div className="card">
            <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="sortable" onClick={() => handleSort('name')}>Student {renderSortIcon('name')}</th>
                  <th className="sortable" onClick={() => handleSort('year')}>Year {renderSortIcon('year')}</th>
                  <th className="sortable" onClick={() => handleSort('class')}>Class {renderSortIcon('class')}</th>
                  <th className="sortable" onClick={() => handleSort('age')}>Age {renderSortIcon('age')}</th>
                  <th>Gender</th>
                  <th>Parent</th>
                  <th>Phone</th>
                  <th>Face</th>
                  <th className="sortable" onClick={() => handleSort('attendanceRate')}>Attendance {renderSortIcon('attendanceRate')}</th>
                  <th className="col-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {paged.map(s => {
                  const hasRate = typeof s.attendanceRate === 'number';
                  return (
                  <tr key={s.id}>
                    <td>
                      <div className="table-student-name">
                        {s.photoSrc ? (
                          <img src={s.photoSrc} alt={s.name} className="avatar student-photo-avatar" />
                        ) : (
                          <div className="avatar">{(s.name || '').split(' ').map(n => n[0]).join('')}</div>
                        )}
                        <Link to={`/dashboard/students/${s.id}`} className="pencil-link">{s.name}</Link>
                      </div>
                    </td>
                    <td><span className="badge badge-info" style={{ fontSize: '0.75rem' }}>Year {s.year}</span></td>
                    <td><span className="class-badge" style={{ borderColor: classColors[s.class], color: classColors[s.class] }}>{s.class}</span></td>
                    <td>{s.age ?? '—'}</td>
                    <td>{genderLabel(s.gender)}</td>
                    <td>{s.parent || '—'}</td>
                    <td>{s.parentPhone || '—'}</td>
                    <td>{s.faceRegistered ? <CheckCircle size={16} color="var(--success)" /> : facesKnown ? <XCircle size={16} color="var(--danger)" /> : '—'}</td>
                    <td>
                      <div className="table-attendance">
                        <div className="mini-progress"><div className="mini-fill" style={{ width: hasRate ? `${s.attendanceRate}%` : '0%' }} /></div>
                        <span className="table-attendance-text">{hasRate ? `${s.attendanceRate}%` : '—'}</span>
                      </div>
                    </td>
                    <td className="col-actions">
                      <div className="table-actions">
                        <button className="btn btn-secondary btn-sm-table" onClick={() => setSelectedStudentId(s.id)}>View</button>
                        {isAdmin && (
                          <>
                            <button className="btn btn-outline btn-sm-table" onClick={() => handleOpenEdit(s)}>Edit</button>
                            <button className="btn btn-danger btn-sm-table" onClick={() => handleOpenDelete(s)}>Delete</button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          </div>
          <Pagination currentPage={page} totalPages={Math.ceil(sorted.length / PER_PAGE)} onPageChange={setPage} />
        </>
      )}

      {/* STUDENT DETAIL MODAL */}
      {selectedStudent && (
        <div className="modal-overlay" onClick={() => setSelectedStudentId(null)}>
          <div className="modal student-detail-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-close">
              <button className="modal-close-btn" onClick={() => setSelectedStudentId(null)}><X size={20} /></button>
            </div>
            <div className="detail-top">
              {selectedStudent.photoSrc ? (
                <img src={selectedStudent.photoSrc} alt={selectedStudent.name} className="detail-avatar" />
              ) : (
                <div className="detail-avatar"><User size={40} /></div>
              )}
              <div>
                <h2 className="detail-name">{selectedStudent.name}</h2>
                <p className="detail-subtitle">
                  Year {selectedStudent.year} &bull; {selectedStudent.class} &bull; Age {selectedStudent.age ?? '—'} &bull; {genderLabel(selectedStudent.gender)}
                </p>
              </div>
            </div>
            <div className="detail-stats">
              <div className="detail-stat">
                <h4>{typeof selectedStudent.attendanceRate === 'number' ? `${selectedStudent.attendanceRate}%` : '—'}</h4>
                <p>Attendance Rate</p>
              </div>
              <div className="detail-stat">
                <h4>{selectedStudent.attendanceStats ? selectedStudent.attendanceStats.present : '—'}</h4>
                <p>Days Present</p>
              </div>
              <div className="detail-stat">
                <h4>{selectedStudent.attendanceStats ? selectedStudent.attendanceStats.absent : '—'}</h4>
                <p>Days Absent</p>
              </div>
              <div className="detail-stat">
                <h4>{selectedStudent.faceRegistered ? 'Yes' : facesKnown ? 'No' : '—'}</h4>
                <p>Face Registered</p>
              </div>
            </div>
            <div className="detail-section">
              <h3>Parent Information</h3>
              <div className="detail-info-grid">
                <div><label>Parent Name</label><p>{selectedStudent.parent || '—'}</p></div>
                <div><label>Phone</label><p>{selectedStudent.parentPhone || '—'}</p></div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ADD / EDIT STUDENT MODAL — admin only */}
      {showModal && isAdmin && (
        <div className="modal-overlay" onClick={handleCloseModal}>
          <div className="modal" onClick={e => e.stopPropagation()}>
          <div className="modal-header">
            <h2>{modalMode === 'edit' ? 'Edit Student' : 'Add New Student'}</h2>
            <button className="modal-close-btn" onClick={handleCloseModal} disabled={submitting}><X size={20} /></button>
          </div>

          {parentLinkComplete ? (
            <div className="student-parent-complete" role="status">
              <CheckCircle size={28} />
              <h3>{modalMode === 'edit' ? 'Student updated' : 'Student registered'}</h3>
              <p>{formName.trim()} is assigned to Year {formYear} {formClassOptions.find(section => section.id === formClassSectionId)?.name || ''}.</p>
              {createdParentForLink?.temporary_password && (
                <div className="student-parent-credentials">
                  <strong>Parent sign-in details — save these before closing</strong>
                  <span>{createdParentForLink.email}</span>
                  <code>{createdParentForLink.temporary_password}</code>
                  <button type="button" className="btn btn-outline" onClick={handleCopyTemporaryPassword}>
                    <Copy size={14} /> {copyPasswordState === 'copied' ? 'Copied' : copyPasswordState === 'failed' ? 'Copy unavailable' : 'Copy temporary password'}
                  </button>
                  <small>Share this password privately with the parent. They can sign in and change it.</small>
                </div>
              )}
              <button type="button" className="btn btn-primary" onClick={handleCloseModal}>Done</button>
            </div>
          ) : (
          <>
            {modalMode === 'add' && (
              <div className="face-upload face-upload-hint">
                <p>Student details are separate from face enrollment</p>
                <small>Add the student and class first. Face enrollment is optional and can be done later after parent consent.</small>
                <p className="face-upload-photo-hint">You can add a photo below.</p>
              </div>
            )}

            <div className="form-group">
              <label>Full Name</label>
              <input
                type="text"
                placeholder="Enter student name"
                className={errors.name ? 'input-error' : ''}
                value={formName}
                onChange={e => { setFormName(e.target.value); setErrors(prev => ({ ...prev, name: '' })); }}
                disabled={submitting}
              />
              {errors.name && <span className="field-error">{errors.name}</span>}
            </div>

            <div className="form-group">
              <label>Student Number {(modalMode === 'edit' || studentSavedForLink) && <span className="user-form-hint">(read-only)</span>}</label>
              <input
                type="text"
                placeholder="e.g. PRISM-AB12CD"
                className={errors.studentNumber ? 'input-error' : ''}
                value={formStudentNumber}
                onChange={e => { setFormStudentNumber(e.target.value); setErrors(prev => ({ ...prev, studentNumber: '' })); }}
                disabled={modalMode === 'edit' || Boolean(studentSavedForLink) || submitting}
              />
              {errors.studentNumber && <span className="field-error">{errors.studentNumber}</span>}
            </div>

            <div className="form-row-3">
              <div className="form-group">
                <label>Year</label>
                <select
                  className={errors.year ? 'input-error' : ''}
                  value={formYear}
                  onChange={e => {
                    setFormYear(e.target.value);
                    // Year changed -> reset class so old class isn't out of range
                    setFormClassSectionId('');
                    setErrors(prev => ({ ...prev, year: '', classSectionId: '' }));
                  }}
                  disabled={submitting}
                >
                  <option value="">Select</option>
                  {(yearOptions || []).map(y => (
                    <option key={y.year_num} value={y.year_num}>Year {y.year_num}</option>
                  ))}
                </select>
                {errors.year && <span className="field-error">{errors.year}</span>}
              </div>
              <div className="form-group">
                <label>Class</label>
                <select
                  className={errors.classSectionId ? 'input-error' : ''}
                  value={formClassSectionId}
                  onChange={e => { setFormClassSectionId(e.target.value); setErrors(prev => ({ ...prev, classSectionId: '' })); }}
                  disabled={!formYear || submitting}
                >
                  <option value="">{formYear ? 'Select' : 'Pick a year first'}</option>
                  {(formClassOptions || []).map(c => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
                {errors.classSectionId && <span className="field-error">{errors.classSectionId}</span>}
              </div>
              <div className="form-group">
                <label>Gender</label>
                <select value={formGender} onChange={e => setFormGender(e.target.value)} disabled={submitting}>
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                </select>
              </div>
            </div>

            <div className="form-group">
              <label>Date of Birth <span className="user-form-hint">(optional)</span></label>
              <input
                type="date"
                value={formDob}
                onChange={e => setFormDob(e.target.value)}
                disabled={submitting}
              />
            </div>

            <div className="form-group">
              <label>Photo <span className="user-form-hint">(optional)</span></label>
              <div className="student-photo-controls">
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="student-photo-input"
                  onChange={handlePhotoChosen}
                  disabled={submitting}
                />
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => photoInputRef.current?.click()}
                  disabled={submitting}
                >Choose photo</button>
                {formPhotoPreview && (
                  <img src={formPhotoPreview} alt="Photo preview" className="avatar student-photo-preview" />
                )}
                {!formPhotoPreview && !formPhotoRemove && modalMode === 'edit' && photoLinksByStudent.get(editingStudentId) && (
                  <img
                    src={photoLinksByStudent.get(editingStudentId)}
                    alt="Current photo"
                    className="avatar student-photo-preview"
                  />
                )}
                {modalMode === 'edit' && !formPhotoRemove && (formPhotoPreview || photoLinksByStudent.get(editingStudentId)) && (
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={handleRemovePhotoClick}
                    disabled={submitting}
                  >Remove photo</button>
                )}
              </div>
              {formPhotoError && <span className="field-error">{formPhotoError}</span>}
            </div>

            {studentSavedForLink && (
              <div className="student-parent-saved-note" role="status">
                <CheckCircle size={16} /> Student record saved. Parent linking can be retried without creating a duplicate student.
              </div>
            )}

            {modalMode === 'edit' && (() => {
              const links = parentsByStudent.get(editingStudentId) || [];
              return links.length > 0 ? (
                <div className="student-parent-current">
                  <strong>Linked parent{links.length === 1 ? '' : 's'}</strong>
                  <div className="student-parent-current-list">
                    {links.map(parent => (
                      <span key={parent.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                        <span style={{ display: 'grid', gap: '2px', minWidth: 0 }}>
                          <strong>{parent.name || 'Parent'}</strong>
                          <small>{parent.relationship}{parent.isPrimary ? ' · Primary contact' : ''}{parent.phone ? ` · ${parent.phone}` : ''}</small>
                        </span>
                        {isAdmin && (
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            onClick={() => setParentToUnlink(parent)}
                            disabled={unlinking}
                          >
                            Unlink
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null;
            })()}

            <section className="student-parent-panel" aria-labelledby="student-parent-heading">
              <div className="student-parent-heading">
                <div>
                  <h3 id="student-parent-heading">Parent / guardian</h3>
                  <p>Optional during registration. You can link a parent now or do it later.</p>
                </div>
                <Link2 size={18} aria-hidden="true" />
              </div>
              <div className="form-group">
                <label htmlFor="student-parent-mode">Parent account</label>
                <select
                  id="student-parent-mode"
                  value={parentMode}
                  disabled={submitting || Boolean(createdParentForLink)}
                  onChange={event => {
                    setParentMode(event.target.value);
                    setSelectedParent(null);
                    setParentSearch('');
                    setNewParentName('');
                    setNewParentEmail('');
                    setNewParentPhone('');
                    setErrors(previous => ({ ...previous, parent: '', parentName: '', parentEmail: '' }));
                    setParentLinkError('');
                  }}
                >
                  <option value="none">Link later</option>
                  <option value="existing">Link existing parent</option>
                  <option value="create">Create parent account</option>
                </select>
              </div>

              {parentMode === 'existing' && !createdParentForLink && (
                <div className="form-group">
                  <label htmlFor="parent-account-search">Find parent by name or email</label>
                  <input
                    id="parent-account-search"
                    type="search"
                    value={parentSearch}
                    placeholder="Type at least 2 characters"
                    onChange={event => { setParentSearch(event.target.value); setSelectedParent(null); setErrors(previous => ({ ...previous, parent: '' })); }}
                    disabled={submitting}
                  />
                  {parentSearchLoading && <small>Searching parent accounts…</small>}
                  {!parentSearchLoading && parentSearchError && (
                    <p className="student-parent-search-error" role="alert">
                      <XCircle size={15} aria-hidden="true" />
                      <span>Search failed — try again.</span>
                      <button type="button" className="btn btn-outline btn-sm" onClick={() => setParentSearchAttempt(n => n + 1)} disabled={submitting}>Try again</button>
                    </p>
                  )}
                  {!parentSearchLoading && !parentSearchError && parentSearch.trim().length >= 2 && parentResults.length === 0 && (
                    <small>No matching parent account. Create one if needed.</small>
                  )}
                  {parentResults.length > 0 && (
                    <div className="student-parent-results" role="listbox" aria-label="Parent accounts">
                      {parentResults.map(parent => (
                        <button
                          type="button"
                          key={parent.id}
                          role="option"
                          aria-selected={selectedParent?.id === parent.id}
                          className={`student-parent-result ${selectedParent?.id === parent.id ? 'is-selected' : ''}`}
                          onClick={() => { setSelectedParent(parent); setParentSearch(parent.full_name); }}
                        >
                          <span>{parent.full_name}</span>
                          <small>{parent.email}{parent.phone ? ` · ${parent.phone}` : ''}</small>
                        </button>
                      ))}
                    </div>
                  )}
                  {selectedParent && <p className="student-parent-selected"><CheckCircle size={15} /> Selected: {selectedParent.full_name} ({selectedParent.email})</p>}
                  {errors.parent && <span className="field-error">{errors.parent}</span>}
                </div>
              )}

              {parentMode === 'create' && !createdParentForLink && (
                <>
                  <div className="form-row-2">
                    <div className="form-group">
                      <label htmlFor="new-parent-name">Parent / guardian name</label>
                      <input id="new-parent-name" value={newParentName} onChange={event => setNewParentName(event.target.value)} placeholder="Full name" disabled={submitting} />
                      {errors.parentName && <span className="field-error">{errors.parentName}</span>}
                    </div>
                    <div className="form-group">
                      <label htmlFor="new-parent-email">Email for sign-in</label>
                      <input id="new-parent-email" type="email" autoComplete="email" value={newParentEmail} onChange={event => setNewParentEmail(event.target.value)} placeholder="parent@example.com" disabled={submitting} />
                      {errors.parentEmail && <span className="field-error">{errors.parentEmail}</span>}
                    </div>
                  </div>
                  <div className="form-group">
                    <label htmlFor="new-parent-phone">Phone <span className="user-form-hint">(optional)</span></label>
                    <input id="new-parent-phone" type="tel" autoComplete="tel" value={newParentPhone} onChange={event => setNewParentPhone(event.target.value)} placeholder="Phone number" disabled={submitting} />
                  </div>
                </>
              )}

              {parentMode !== 'none' && (
                <div className="form-group">
                  <label htmlFor="parent-relationship">Relationship to student</label>
                  <select id="parent-relationship" value={parentRelationship} onChange={event => setParentRelationship(event.target.value)} disabled={submitting}>
                    <option value="mother">Mother</option>
                    <option value="father">Father</option>
                    <option value="guardian">Guardian</option>
                    <option value="other">Other</option>
                  </select>
                </div>
              )}

              {createdParentForLink && !parentLinkComplete && (
                <div className="student-parent-credentials" role="status">
                  <UserPlus size={17} />
                  <strong>Parent account created: {createdParentForLink.email}</strong>
                  {createdParentForLink.temporary_password && <><code>{createdParentForLink.temporary_password}</code><button type="button" className="btn btn-outline btn-sm" onClick={handleCopyTemporaryPassword}><Copy size={14} /> {copyPasswordState === 'copied' ? 'Copied' : 'Copy password'}</button></>}
                  <small>Account will be linked when you save. If linking fails, retry uses this account and does not create another.</small>
                </div>
              )}
              {parentLinkError && <p className="student-parent-error" role="alert">{parentLinkError}</p>}
            </section>

            <div className="modal-footer">
              <button className="btn btn-outline" onClick={handleCloseModal} disabled={submitting}>Cancel</button>
              <button className="btn btn-primary" onClick={handleSubmitStudent} disabled={submitting}>
                {submitting
                  ? 'Saving...'
                  : (studentSavedForLink && parentMode !== 'none' ? 'Retry Parent Link' : modalMode === 'edit' ? 'Save Changes' : 'Register Student')}
              </button>
            </div>
          </>
          )}
          </div>
        </div>
      )}

      {/* DELETE STUDENT CONFIRMATION — admin only */}
      {studentToDelete && isAdmin && (
        <div className="modal-overlay" onClick={handleCancelDelete}>
          <div className="modal student-delete-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Delete Student?</h2>
              <button className="modal-close-btn" onClick={handleCancelDelete} disabled={deleting}><X size={20} /></button>
            </div>
            <p className="student-delete-message">
              Delete <strong>{studentToDelete.name}</strong>? This also removes
              all their attendance records, parent links, and teacher notes.
            </p>
            <div className="modal-footer">
              <button className="btn btn-outline" onClick={handleCancelDelete} disabled={deleting}>Cancel</button>
              <button className="btn btn-danger" onClick={handleConfirmDelete} disabled={deleting}>
                {deleting ? 'Deleting...' : 'Delete Student'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* UNLINK PARENT CONFIRMATION: opened from the edit form's
          linked-parent list. Rendered after the student modal in the DOM so
          the confirm overlay paints above it. */}
      {parentToUnlink && (
        <div className="modal-overlay" onClick={handleCancelUnlink}>
          <div className="modal student-delete-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Unlink parent?</h2>
              <button className="modal-close-btn" onClick={handleCancelUnlink} disabled={unlinking}><X size={20} /></button>
            </div>
            <p className="student-delete-message">
              Unlink <strong>{parentToUnlink.name || 'this parent'}</strong> from <strong>{formName.trim() || 'this student'}</strong>?
            </p>
            <div className="modal-footer">
              <button className="btn btn-outline" onClick={handleCancelUnlink} disabled={unlinking}>Cancel</button>
              <button className="btn btn-danger" onClick={handleConfirmUnlink} disabled={unlinking}>
                {unlinking ? 'Unlinking...' : 'Unlink'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
