import { useState, useMemo, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { UserCog, Plus, X, Shield, Activity, Settings, Trash2, Edit3, Download, Cpu, Wifi, Server, CheckCircle, Power, Users, ArrowUp, ArrowDown, Camera, UserCheck, UserX, ScanFace, Check, Filter, ShieldAlert, ShieldCheck, Lock, KeyRound, Copy, FileCheck } from 'lucide-react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { classColors } from '../data/mockData';
import useProfiles from '../hooks/useProfiles';
import useAiModels from '../hooks/useAiModels';
import useStudents from '../hooks/useStudents';
import useEnrolledFaces from '../hooks/useEnrolledFaces';
import useYears from '../hooks/useYears';
import useClassSections from '../hooks/useClassSections';
import AdminConsents from './AdminConsents';
import AdminExports from './AdminExports';
import AdminAuditLogs from './AdminAuditLogs';
import { supabase } from '../lib/supabase';
import { useToast } from '../components/Toast';
import { apiUrl, aiUrl } from '../lib/api';
import { useAuth } from '../contexts/AuthContext.jsx';
import { SkeletonTable } from '../components/Skeleton';
import Pagination from '../components/Pagination';
import EnrollmentCamera from '../components/EnrollmentCamera';
import ClassroomEnrollment from '../components/ClassroomEnrollment';
import './AdminPanel.css';

const PER_PAGE = 8;

// System Settings defaults: mirror the seeded values in migrations
// 0005_app_settings_and_checkout.sql, 0010_autorestart_setting.sql,
// 0012_classroom_label.sql and the absence-email digest additions
// (absence_email_enabled / absence_email_cutoff) — single app_settings
// row, id = 1.
const SETTINGS_DEFAULTS = {
  school_name: 'PRISM-AI Primary School',
  late_cutoff: '08:00',
  det_size: 320,
  match_threshold: 0.4,
  classroom_label: 'CLASS_1A',
  autorestart_ai: true,
  absence_email_enabled: true,
  absence_email_cutoff: '09:30',
};
// Face-detection input sizes the AI service accepts (pixels).
const DET_SIZE_OPTIONS = [320, 640, 960, 1280];

// Normalizes the GET /api/ai/process body for this panel. orphan/note flag
// an unsupervised AI child that survived a server restart and still holds
// the camera port (the force-stop control); autorestart_enabled and
// autorestarts_recent back the AI tab status line. Fields an older server
// does not send stay null so the UI can fall back to the settings row.
const readAiProcDetail = (d) => ({
  orphan: Boolean(d?.orphan),
  note: typeof d?.note === 'string' ? d.note : '',
  autorestartEnabled: typeof d?.autorestart_enabled === 'boolean' ? d.autorestart_enabled : null,
  autorestartsRecent: Number.isFinite(Number(d?.autorestarts_recent))
    ? Number(d.autorestarts_recent)
    : null,
});

// Normalizes the POST /api/digest/run body for the settings tab result line.
// Without a sending password configured the server answers as a dry run
// (recipients it would email, nothing sent); with one configured it reports
// the sent count. recipients may arrive as an array or a ready count, so
// both spellings and missing fields fall through to null and the panel
// shows an honest fallback instead of guessing.
const readDigestRunResult = (d) => {
  const asCount = (v) => (Number.isFinite(Number(v)) && v != null ? Number(v) : null);
  return {
    dryRun: d?.dryRun === true || d?.dry_run === true,
    recipients: Array.isArray(d?.recipients) ? d.recipients.length : asCount(d?.recipients),
    sent: asCount(d?.sent),
  };
};

export default function AdminPanel() {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryTab = searchParams.get('tab');
  const tab = ['users', 'consents', 'exports', 'settings', 'logs', 'ai', 'faces'].includes(queryTab) ? queryTab : 'users';

  const handleTabClick = (newTab) => {
    setSearchParams(previous => {
      const next = new URLSearchParams(previous);
      next.set('tab', newTab);
      return next;
    });
  };
  const [showModal, setShowModal] = useState(false);

  // Toast
  const toast = useToast();

  // Pagination
  const [userPage, setUserPage] = useState(1);

  // Sorting
  const [sortCol, setSortCol] = useState(null);
  const [sortDir, setSortDir] = useState('asc');

  // Form state — used for both Add and Edit modal modes
  const [modalMode, setModalMode] = useState('add'); // 'add' | 'edit'
  const [editingUserId, setEditingUserId] = useState(null);
  const [formName, setFormName] = useState('');
  const [formEmail, setFormEmail] = useState('');
  const [formRole, setFormRole] = useState('teacher');
  const [formPhone, setFormPhone] = useState('');
  const [formAvatarUrl, setFormAvatarUrl] = useState('');
  const [, setFormClass] = useState(''); // formClass value is unused; only the setter resets the field
  const [formErrors, setFormErrors] = useState({});
  const [formSubmitting, setFormSubmitting] = useState(false);

  // Delete confirmation state
  const [userToDelete, setUserToDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);

  // Reset password confirmation state (User Management tab)
  const [userToReset, setUserToReset] = useState(null);
  const [resetting, setResetting] = useState(false);

  // Temporary password dialog, shared by the reset flow and the Add User
  // flow: { name, password }. Shown once per issued password.
  const [tempPasswordDialog, setTempPasswordDialog] = useState(null);
  const [copyPasswordState, setCopyPasswordState] = useState('idle');

  // F8 leaver controls: deactivate / reactivate an account. The deactivate
  // dialog holds the target user and, after a 409, the homeroom classes the
  // server says must be handed over (one reassignment select per class).
  const [deactivateDialog, setDeactivateDialog] = useState(null); // { user, classes: [] }
  const [reassignSelections, setReassignSelections] = useState({}); // { [classId]: teacherId | null }
  const [reactivateUser, setReactivateUser] = useState(null);
  // One in-flight flag for both status changes; the two dialogs never open
  // at the same time.
  const [statusBusy, setStatusBusy] = useState(false);

  // User Management filter
  const [roleFilter, setRoleFilter] = useState('all');
  // F7: users search box next to the role filter. Matches full name, email
  // or phone, case-insensitive; empty (or blank) means no filtering.
  const [userSearch, setUserSearch] = useState('');

  // Face Registration state
  const [faceYearFilter, setFaceYearFilter] = useState('all');
  const [faceClassFilter, setFaceClassFilter] = useState('all');
  const [faceStatusFilter, setFaceStatusFilter] = useState('all');
  const [facePage, setFacePage] = useState(1);

  // --- Auth (admin's JWT for /api/admin/users calls) ---
  const { session, user: authUser, profile } = useAuth();
  const isAdmin = profile?.role === 'admin';

  // Face enrollment state (admin-only panel)
  const [enrollStudentId, setEnrollStudentId] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  // Active browser-camera enrollment session (null when idle):
  // { sessionId, studentName, requiredCaptures, source?, cameraLabel? }.
  // Set once POST /api/ai/enroll/session succeeds; source 'classroom'
  // renders ClassroomEnrollment (the recognition camera), anything else
  // renders EnrollmentCamera (the admin's browser camera).
  const [enrollSession, setEnrollSession] = useState(null);
  // Inline reason a session could not start (no consent, session
  // already active, GPU offline, helper down). Toasted and shown
  // under the picker.
  const [enrollNotice, setEnrollNotice] = useState(null);
  // Lets the per-card "Register Face" buttons scroll the operator up to the
  // enrollment card after preselecting the student in its picker.
  const enrollCardRef = useRef(null);
  // E5: pupil picker state for the "Enroll a new face" card. Search text,
  // year, class and status narrow the clickable pupil list; the per-card
  // Register Face buttons clear them so the row they pick stays visible.
  const [enrollSearch, setEnrollSearch] = useState('');
  const [enrollYearFilter, setEnrollYearFilter] = useState('all');
  const [enrollClassFilter, setEnrollClassFilter] = useState('all');
  const [enrollStatusFilter, setEnrollStatusFilter] = useState('all');

  // Real face-enrollment status: Set of lowercased names from
  // ai-service/edge/enrolled_students.json (served by GET /api/ai/enrolled).
  // The shared hook polls every 30s so freshly enrolled students appear
  // without a manual reload; we also refetch immediately after a successful
  // enrollment via refreshEnrolledFaces().
  const { isEnrolled, refresh: refreshEnrolledFaces } = useEnrolledFaces();

  // --- Supabase-backed data ---
  const profilesArgs = roleFilter === 'all' ? {} : { role: roleFilter };
  const { profiles, loading: profilesLoading, error: profilesError, refresh: refreshProfiles } = useProfiles(profilesArgs);
  // F8: separate teacher list for the deactivate dialog's homeroom
  // reassignment selects (all active teachers plus None). Kept apart from
  // the table list above, which the role filter narrows.
  const { profiles: teacherProfiles } = useProfiles({ role: 'teacher' });
  const { models: aiModels, loading: modelsLoading, error: modelsError } = useAiModels();
  const { students: studentList, loading: studentsLoading, error: studentsError } = useStudents();
  // Real year / class lists for the Face Registration filters (P7): the old
  // mock years/classes arrays are gone.
  const { years } = useYears();
  const { classSections } = useClassSections();

  // --- Overview system health (best-effort single fetch) ---
  // Active Cameras = is the Express process currently supervising the Python
  // AI (GET /api/ai/process, same source the Camera page uses; staff-only, so
  // it carries the admin's JWT). System Uptime = GET /api/health
  // uptimeSeconds; /api/health itself is public — when it cannot be reached
  // at all the Express bridge is down and the card reads 'Offline'.
  const [aiProcRunning, setAiProcRunning] = useState(false);
  const [uptimeSeconds, setUptimeSeconds] = useState(null);
  // null = still checking, true = reachable, false = unreachable ('Offline').
  const [serverOnline, setServerOnline] = useState(null);
  // Detail from the same GET /api/ai/process call (orphan force-stop control
  // and the AI tab auto-restart status line).
  const [aiProcDetail, setAiProcDetail] = useState({
    orphan: false,
    note: '',
    autorestartEnabled: null,
    autorestartsRecent: null,
  });
  // POST /api/ai/restart in flight: stop + start reloads the model, up to
  // ~30s, so every card's Restart button stays disabled until it settles.
  const [aiRestarting, setAiRestarting] = useState(false);
  // DELETE /api/ai/process (orphan force stop) in flight.
  const [killingOrphan, setKillingOrphan] = useState(false);
  // Set by the AI tab's 'Re-enroll Faces' button: switch to the Face
  // Registration tab first, then an effect scrolls to the enrollment card
  // once it has mounted. A ref keeps this out of render state so the
  // reset never counts as setState inside the effect.
  const pendingEnrollScrollRef = useRef(false);
  // Bumped after an orphan force stop so the AI tab refetches the process
  // snapshot immediately instead of waiting for the next tab open.
  const [procRefreshTick, setProcRefreshTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const token = session?.access_token;
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    fetch(aiUrl('/api/ai/process'), { headers })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (!cancelled && d) {
          setAiProcRunning(Boolean(d.running));
          setAiProcDetail(readAiProcDetail(d));
        }
      })
      .catch(() => { /* server offline — card stays at 0 */ });
    fetch(apiUrl('/api/health'), { headers })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (cancelled) return;
        setServerOnline(Boolean(d));
        if (!d) return;
        const secs = Number(d.uptimeSeconds);
        if (Number.isFinite(secs)) setUptimeSeconds(secs);
      })
      .catch(() => {
        if (cancelled) return;
        setServerOnline(false); // Express bridge unreachable — card shows 'Offline'
      });
    return () => { cancelled = true; };
  }, [session?.access_token]);

  // AI tab opened (or an orphan force stop just ran): pull a fresh process
  // snapshot so the status line and the orphan control reflect now, not
  // page load. Same .then shape as the Overview fetch above; the setStates
  // stay inside the callbacks so they are never synchronous effect work.
  useEffect(() => {
    if (tab !== 'ai' || !isAdmin) return;
    let cancelled = false;
    const token = session?.access_token;
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    fetch(aiUrl('/api/ai/process'), { headers })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (cancelled || !d) return;
        setAiProcRunning(Boolean(d.running));
        setAiProcDetail(readAiProcDetail(d));
      })
      .catch(() => { /* bridge offline: keep the last known detail */ });
    return () => { cancelled = true; };
  }, [tab, isAdmin, procRefreshTick, session?.access_token]);

  // Derived from /api/ai/enrolled (which reads enrolled_students.json on the
  // server). Maps student.id → true if that student has an enrolled face,
  // matched by UUID (name only for legacy unlinked entries), so namesakes
  // are reported independently.
  const faceStatus = useMemo(() => {
    const map = {};
    studentList.forEach(s => { map[s.id] = isEnrolled(s); });
    return map;
  }, [studentList, isEnrolled]);

  // Biometric consent map: studentId → 'granted' | 'refused' | 'pending'
  // PDPA s.40 requires explicit parental consent before face data can be processed.
  // Face enrolment is gated on this map in handleRegisterFace below.
  const [consentMap, setConsentMap] = useState({});
  useEffect(() => {
    let cancelled = false;
    supabase
      .from('biometric_consents')
      .select('student_id, granted, revoked_at, created_at')
      .is('revoked_at', null)
      .order('created_at', { ascending: false })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.warn('AdminPanel: failed to load biometric_consents', error.message);
          return;
        }
        const map = {};
        (data || []).forEach(row => {
          if (!(row.student_id in map)) {
            map[row.student_id] = row.granted ? 'granted' : 'refused';
          }
        });
        setConsentMap(map);
      });
    return () => { cancelled = true; };
  }, [studentList.length]);

  const consentStatusFor = (studentId) => consentMap[studentId] || 'pending';

  // F7: user search, applied before the sort so the two compose. The role
  // filter has already narrowed `profiles` server-side by this point.
  const searchedUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter((u) => {
      const name = (u.full_name || '').toLowerCase();
      const email = (u.email || '').toLowerCase();
      const phone = (u.phone || '').toLowerCase();
      return name.includes(q) || email.includes(q) || phone.includes(q);
    });
  }, [profiles, userSearch]);

  // Sort users
  const handleSort = (col) => {
    if (sortCol === col) {
      setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortCol(col);
      setSortDir('asc');
    }
    setUserPage(1);
  };

  const sortedUsers = [...searchedUsers].sort((a, b) => {
    if (!sortCol) return 0;
    const aVal = (a[sortCol] || '').toString().toLowerCase();
    const bVal = (b[sortCol] || '').toString().toLowerCase();
    if (aVal < bVal) return sortDir === 'asc' ? -1 : 1;
    if (aVal > bVal) return sortDir === 'asc' ? 1 : -1;
    return 0;
  });

  // Paginate users
  const totalUserPages = Math.ceil(sortedUsers.length / PER_PAGE);
  const paginatedUsers = sortedUsers.slice((userPage - 1) * PER_PAGE, userPage * PER_PAGE);

  // F7: typing in the search box restarts the pagination, same as the role
  // filter does.
  const handleSearchChange = (value) => {
    setUserSearch(value);
    setUserPage(1);
  };

  const handleRoleFilter = (r) => {
    setRoleFilter(r);
    setUserPage(1);
  };

  // Sort indicator (plain render function, not a component, so it is not recreated during render)
  const renderSortIcon = (col) => {
    if (sortCol !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />;
  };

  // Form validation — required fields depend on the modal mode.
  const validateForm = () => {
    const errors = {};
    if (!formName.trim()) errors.name = 'Name is required';
    if (!formEmail.trim()) {
      errors.email = 'Email is required';
    } else if (!formEmail.includes('@')) {
      errors.email = 'Email must contain @';
    }
    return errors;
  };

  const resetForm = () => {
    setEditingUserId(null);
    setFormName('');
    setFormEmail('');
    setFormRole('teacher');
    setFormPhone('');
    setFormAvatarUrl('');
    setFormClass('');
    setFormErrors({});
    setFormSubmitting(false);
  };

  const handleOpenAddUser = () => {
    setModalMode('add');
    resetForm();
    setShowModal(true);
  };

  const handleOpenEditUser = (u) => {
    setModalMode('edit');
    setEditingUserId(u.id);
    setFormName(u.full_name || '');
    setFormEmail(u.email || '');
    setFormRole(u.role || 'teacher');
    setFormPhone(u.phone || '');
    setFormAvatarUrl(u.avatar_url || '');
    setFormClass('');
    setFormErrors({});
    setFormSubmitting(false);
    setShowModal(true);
  };

  const handleCloseModal = () => {
    if (formSubmitting) return;
    setShowModal(false);
    resetForm();
  };

  const apiHeaders = () => {
    const token = session?.access_token;
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  const parseApiError = async (res) => {
    try {
      const body = await res.json();
      return body?.error || `Request failed (${res.status})`;
    } catch {
      return `Request failed (${res.status})`;
    }
  };

  const handleSubmitUser = async () => {
    const errors = validateForm();
    setFormErrors(errors);
    if (Object.keys(errors).length > 0) return;

    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }

    setFormSubmitting(true);
    try {
      if (modalMode === 'add') {
        const payload = {
          email: formEmail.trim(),
          full_name: formName.trim(),
          role: formRole,
        };
        if (formPhone.trim()) payload.phone = formPhone.trim();

        const res = await fetch(apiUrl('/api/admin/users'), {
          method: 'POST',
          headers: apiHeaders(),
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const msg = await parseApiError(res);
          toast(msg, 'error');
          setFormSubmitting(false);
          return;
        }

        // The server creates the account straight away and returns the password
        // it generated, if it generated one. Surface it in the shared
        // "Temporary password" dialog so the admin can hand it to the user.
        const created = await res.json().catch(() => null);
        const tempPassword = created?.temporary_password;
        toast('User created', 'success');
        if (tempPassword) {
          setCopyPasswordState('idle');
          setTempPasswordDialog({ name: payload.full_name, password: tempPassword });
        }
        setShowModal(false);
        resetForm();
        refreshProfiles();
      } else {
        // Edit mode — PATCH only the editable fields.
        const payload = {
          email: formEmail.trim(),
          full_name: formName.trim(),
          role: formRole,
          phone: formPhone.trim() || null,
          avatar_url: formAvatarUrl.trim() || null,
        };

        const res = await fetch(apiUrl(`/api/admin/users/${editingUserId}`), {
          method: 'PATCH',
          headers: apiHeaders(),
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const msg = await parseApiError(res);
          toast(msg, 'error');
          setFormSubmitting(false);
          return;
        }

        toast('User updated', 'success');
        setShowModal(false);
        resetForm();
        refreshProfiles();
      }
    } catch (err) {
      console.error('admin user submit failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
      setFormSubmitting(false);
    }
  };

  const handleOpenDeleteUser = (u) => {
    setUserToDelete(u);
  };

  const handleCancelDelete = () => {
    if (deleting) return;
    setUserToDelete(null);
  };

  const handleConfirmDelete = async () => {
    if (!userToDelete) return;
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }

    setDeleting(true);
    try {
      const res = await fetch(apiUrl(`/api/admin/users/${userToDelete.id}`), {
        method: 'DELETE',
        headers: apiHeaders(),
      });

      if (!res.ok) {
        const msg = await parseApiError(res);
        toast(msg, 'error');
        setDeleting(false);
        return;
      }

      toast(`Deleted ${userToDelete.full_name || 'user'}`, 'success');
      setUserToDelete(null);
      setDeleting(false);
      refreshProfiles();
    } catch (err) {
      console.error('admin user delete failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
      setDeleting(false);
    }
  };

  // --- F8 leaver controls: deactivate / reactivate an account ------------
  // Deactivation keeps every record; the leaver just cannot sign in any
  // more. When a teacher still owns homeroom classes the status route
  // answers 409 with the class list and the dialog grows one reassignment
  // select per class; the next press re-sends the PATCH with the reassign
  // map. On the live database (migration 0024 not yet applied) the route
  // answers 500 and the server's error text is toasted.
  const handleOpenDeactivate = (u) => {
    setReassignSelections({});
    setDeactivateDialog({ user: u, classes: [] });
  };

  const handleCancelDeactivate = () => {
    if (statusBusy) return;
    setDeactivateDialog(null);
    setReassignSelections({});
  };

  const handleReassignChange = (classId, value) => {
    setReassignSelections(prev => ({ ...prev, [classId]: value || null }));
  };

  const handleConfirmDeactivate = async () => {
    const dialog = deactivateDialog;
    if (!dialog) return;
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }

    setStatusBusy(true);
    try {
      const payload = { is_active: false };
      if (dialog.classes.length > 0) {
        payload.reassign = {};
        for (const c of dialog.classes) {
          payload.reassign[c.id] = reassignSelections[c.id] ?? null;
        }
      }

      const res = await fetch(apiUrl(`/api/admin/users/${dialog.user.id}/status`), {
        method: 'PATCH',
        headers: apiHeaders(),
        body: JSON.stringify(payload),
      });

      if (res.status === 409) {
        // The teacher still owns classes: grow the dialog with one select
        // per class and let the admin pick before re-sending.
        const body = await res.json().catch(() => null);
        setDeactivateDialog({
          user: dialog.user,
          classes: Array.isArray(body?.classes) ? body.classes : [],
        });
        setStatusBusy(false);
        return;
      }

      if (!res.ok) {
        const msg = await parseApiError(res);
        toast(msg, 'error');
        setStatusBusy(false);
        return;
      }

      // End the leaver's session: no token in the body, answer ignored.
      fetch(apiUrl(`/api/admin/users/${dialog.user.id}/signout`), {
        method: 'POST',
        headers: apiHeaders(),
      }).catch(() => { /* best effort */ });

      toast(`Deactivated ${dialog.user.full_name || 'user'}`, 'success');
      setDeactivateDialog(null);
      setReassignSelections({});
      setStatusBusy(false);
      refreshProfiles();
    } catch (err) {
      console.error('admin user deactivate failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
      setStatusBusy(false);
    }
  };

  const handleOpenReactivate = (u) => {
    setReactivateUser(u);
  };

  const handleCancelReactivate = () => {
    if (statusBusy) return;
    setReactivateUser(null);
  };

  const handleConfirmReactivate = async () => {
    const target = reactivateUser;
    if (!target) return;
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }

    setStatusBusy(true);
    try {
      const res = await fetch(apiUrl(`/api/admin/users/${target.id}/status`), {
        method: 'PATCH',
        headers: apiHeaders(),
        body: JSON.stringify({ is_active: true }),
      });

      if (!res.ok) {
        const msg = await parseApiError(res);
        toast(msg, 'error');
        setStatusBusy(false);
        return;
      }

      toast(`Reactivated ${target.full_name || 'user'}`, 'success');
      setReactivateUser(null);
      setStatusBusy(false);
      refreshProfiles();
    } catch (err) {
      console.error('admin user reactivate failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
      setStatusBusy(false);
    }
  };

  // Reset password: confirm dialog, then POST /api/admin/users/:id/password
  // with no body so the server generates the temporary password.
  const handleOpenResetPassword = (u) => {
    setUserToReset(u);
  };

  const handleCancelResetPassword = () => {
    if (resetting) return;
    setUserToReset(null);
  };

  const handleConfirmResetPassword = async () => {
    if (!userToReset) return;
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }

    setResetting(true);
    try {
      const res = await fetch(apiUrl(`/api/admin/users/${userToReset.id}/password`), {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({}),
      });

      if (!res.ok) {
        const msg = await parseApiError(res);
        toast(msg, 'error');
        setResetting(false);
        return;
      }

      const body = await res.json().catch(() => null);
      const newPassword = body?.temporary_password;
      if (!newPassword) {
        toast('Password reset succeeded but the server did not return a password.', 'error');
        setResetting(false);
        return;
      }

      const resetName = userToReset.full_name || 'user';
      setResetting(false);
      setUserToReset(null);
      setCopyPasswordState('idle');
      setTempPasswordDialog({ name: resetName, password: newPassword });
    } catch (err) {
      console.error('admin user password reset failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
      setResetting(false);
    }
  };

  // Temporary password dialog copy button (same clipboard pattern as the
  // Students page's temporary-password copy).
  const handleCloseTempPassword = () => {
    setTempPasswordDialog(null);
    setCopyPasswordState('idle');
  };

  const handleCopyTempPassword = async () => {
    if (!tempPasswordDialog?.password) return;
    try {
      await navigator.clipboard.writeText(tempPasswordDialog.password);
      setCopyPasswordState('copied');
    } catch {
      setCopyPasswordState('failed');
    }
  };

  // Face Registration helpers
  const faceFilteredStudents = studentList.filter(s => {
    if (faceYearFilter !== 'all' && s.year_num !== Number(faceYearFilter)) return false;
    const className = s.class_section?.name;
    if (faceClassFilter !== 'all' && className !== faceClassFilter) return false;
    if (faceStatusFilter === 'registered' && !faceStatus[s.id]) return false;
    if (faceStatusFilter === 'not_registered' && faceStatus[s.id]) return false;
    return true;
  });

  const totalFaces = studentList.length;
  const registeredFaces = studentList.filter(s => faceStatus[s.id]).length;
  const notRegisteredFaces = totalFaces - registeredFaces;
  const registrationRate = totalFaces > 0 ? Math.round((registeredFaces / totalFaces) * 100) : 0;

  const FACE_PER_PAGE = 12;
  const totalFacePages = Math.ceil(faceFilteredStudents.length / FACE_PER_PAGE);
  const paginatedFaceStudents = faceFilteredStudents.slice((facePage - 1) * FACE_PER_PAGE, facePage * FACE_PER_PAGE);

  // Build progress data grouped by year and class. Uses the real years and
  // class sections from Supabase (P7) — groups with no students are skipped.
  const getProgressData = () => {
    const filteredYears = faceYearFilter === 'all' ? years.map(y => y.year_num) : [Number(faceYearFilter)];
    // class_sections holds one row per section, so class names repeat across years; dedupe them.
    const filteredClasses = faceClassFilter === 'all' ? [...new Set(classSections.map(c => c.name))] : [faceClassFilter];
    const groups = [];
    filteredYears.forEach(y => {
      filteredClasses.forEach(c => {
        const classStudents = studentList.filter(s => s.year_num === y && s.class_section?.name === c);
        if (classStudents.length === 0) return;
        const reg = classStudents.filter(s => faceStatus[s.id]).length;
        groups.push({ year: y, class: c, registered: reg, total: classStudents.length, pct: Math.round((reg / classStudents.length) * 100) });
      });
    });
    return groups;
  };

  // Colour for a class name: palette map first (seed colours match it),
  // then the class section's own colour column, then plain ink.
  const classColorOf = (name) => classColors[name]
    || classSections.find(c => c.name === name)?.color
    || 'var(--ink)';

  // Class names repeat across years in class_sections — offer each once.
  const faceClassNames = useMemo(
    () => [...new Set(classSections.map(c => c.name))],
    [classSections],
  );

  // E5: pupil picker derived state. Class options are the class names found
  // in the pupil data for the chosen year (all years when no year is set);
  // the list applies the four filters and sorts by year, class, name.
  const enrollClassOptions = useMemo(() => {
    const pool = enrollYearFilter === 'all'
      ? studentList
      : studentList.filter(s => s.year_num === Number(enrollYearFilter));
    return [...new Set(pool.map(s => s.class_section?.name).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));
  }, [enrollYearFilter, studentList]);

  const enrollPickerStudents = useMemo(() => {
    const q = enrollSearch.trim().toLowerCase();
    return studentList
      .filter(s => {
        if (q) {
          const name = (s.full_name || '').toLowerCase();
          const number = String(s.student_number || '').toLowerCase();
          if (!name.includes(q) && !number.includes(q)) return false;
        }
        if (enrollYearFilter !== 'all' && s.year_num !== Number(enrollYearFilter)) return false;
        if (enrollClassFilter !== 'all' && s.class_section?.name !== enrollClassFilter) return false;
        const consent = consentMap[s.id] || 'pending';
        if (enrollStatusFilter === 'granted' && consent !== 'granted') return false;
        if (enrollStatusFilter === 'pending' && consent !== 'pending') return false;
        if (enrollStatusFilter === 'refused' && consent !== 'refused') return false;
        if (enrollStatusFilter === 'registered' && !faceStatus[s.id]) return false;
        if (enrollStatusFilter === 'not_registered' && faceStatus[s.id]) return false;
        return true;
      })
      .sort((a, b) => {
        if ((a.year_num ?? 0) !== (b.year_num ?? 0)) return (a.year_num ?? 0) - (b.year_num ?? 0);
        const classA = a.class_section?.name || '';
        const classB = b.class_section?.name || '';
        if (classA !== classB) return classA.localeCompare(classB);
        return (a.full_name || '').localeCompare(b.full_name || '');
      });
  }, [enrollSearch, enrollYearFilter, enrollClassFilter, enrollStatusFilter, studentList, consentMap, faceStatus]);

  // E5: the picked pupil, shown next to the Start buttons as
  // "Name (Year n Class)" or "No pupil picked".
  const pickedEnrollStudent = studentList.find(s => s.id === enrollStudentId) || null;
  const pickedEnrollLabel = pickedEnrollStudent
    ? `${pickedEnrollStudent.full_name} (Year ${pickedEnrollStudent.year_num}${pickedEnrollStudent.class_section?.name ? ` ${pickedEnrollStudent.class_section.name}` : ''})`
    : 'No pupil picked';

  // E5: a class picked under one year may not exist under another; the year
  // select falls back to All classes so it never shows a dead option.
  const handleEnrollYearChange = (value) => {
    setEnrollYearFilter(value);
    if (enrollClassFilter === 'all') return;
    const pool = value === 'all'
      ? studentList
      : studentList.filter(s => s.year_num === Number(value));
    if (!pool.some(s => s.class_section?.name === enrollClassFilter)) {
      setEnrollClassFilter('all');
    }
  };

  const handleRegisterFace = (student) => {
    const status = consentStatusFor(student.id);
    if (status === 'pending') {
      toast(
        `Cannot enrol: no parental consent on file for ${student.full_name}. The parent must complete the Biometric Consent in the Parent Portal first.`,
        'error',
        5000,
      );
      return;
    }
    if (status === 'refused') {
      toast(
        `Parent has explicitly refused biometric processing for ${student.full_name}. Use manual attendance.`,
        'error',
        5000,
      );
      return;
    }
    if (!isAdmin) {
      toast('Face enrollment is admin-only.', 'error');
      return;
    }
    // The capture itself runs through the enrollment card's flow — preselect
    // the student there and bring the operator to it. The picker filters are
    // cleared too so the picked row is visible (and highlighted) in the list.
    setEnrollStudentId(student.id);
    setEnrollSearch('');
    setEnrollYearFilter('all');
    setEnrollClassFilter('all');
    setEnrollStatusFilter('all');
    enrollCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast(`${student.full_name} selected — click Start Enrollment when ready.`, 'info');
  };

  // The model cards used to carry a 'Retrain' stub; no in-app retraining
  // exists, so that button is gone. 'Re-enroll Faces' hands the operator to
  // the real thing instead: the enrollment card on the Face Registration
  // tab. The card only mounts with the tab, so the scroll is deferred: the
  // effect above completes it after the switch has rendered (same
  // scrollIntoView the Register Face buttons use).
  const handleReenrollFaces = () => {
    pendingEnrollScrollRef.current = true;
    handleTabClick('faces');
  };

  useEffect(() => {
    if (!pendingEnrollScrollRef.current || tab !== 'faces') return;
    pendingEnrollScrollRef.current = false;
    enrollCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [tab]);

  // Delete the stored face embedding for a student (admin-only endpoint).
  // Re-enrolling afterwards is just the normal Register Face flow.
  const handleRemoveFace = async (student) => {
    if (!student) return;
    if (!isAdmin || !session?.access_token) {
      toast('Removing a face enrollment is admin-only.', 'error');
      return;
    }
    const ok = window.confirm(
      `Remove the enrolled face for ${student.full_name}? The camera will no longer recognize them until they are enrolled again.`,
    );
    if (!ok) return;
    try {
      const res = await fetch(aiUrl(`/api/ai/enrolled/${encodeURIComponent(student.full_name)}?student_uuid=${encodeURIComponent(student.id)}`), {
        method: 'DELETE',
        headers: apiHeaders(),
      });
      if (!res.ok) {
        toast(await parseApiError(res), 'error', 5000);
        return;
      }
      const body = await res.json().catch(() => ({}));
      toast(
        `Removed face enrollment for ${body.name || student.full_name}.${body.aiRunning ? ' Restart the AI to apply it to the live camera.' : ''}`,
        'success',
        5000,
      );
      refreshEnrolledFaces();
    } catch (err) {
      console.error('remove face failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
    }
  };

  // Start an in-browser enrollment session for the selected student.
  // Consent stays a client-side check for instant feedback (the server
  // enforces it too). On success the EnrollmentCamera component takes
  // over and drives /api/ai/enroll/frame + /api/ai/enroll/complete.
  // Error bodies carry operator-friendly messages (GPU offline, helper
  // down, session already active), so prefer them for the toast.
  const enrollErrorMessage = async (res) => {
    try {
      const body = await res.json();
      return body?.message || body?.error || `Request failed (${res.status})`;
    } catch {
      return `Request failed (${res.status})`;
    }
  };

  // Restart the single supervised AI process (stop + start = model reload,
  // up to ~30s). Every model card carries a Restart button but they all
  // drive the same one AI process; aiRestarting disables all of them until
  // the request settles so a second click cannot double-fire it. Error
  // bodies carry operator-facing text (GPU refusals, restart already in
  // progress), so the toast repeats the server's words verbatim. The busy
  // flag clears after the try/catch, never in a finally block: a setState
  // in finally silently disables the React Compiler lint for this file.
  const handleRestartAi = async () => {
    if (aiRestarting) return;
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }
    setAiRestarting(true);
    try {
      const res = await fetch(aiUrl('/api/ai/restart'), {
        method: 'POST',
        headers: apiHeaders(),
      });
      if (res.ok) {
        toast('AI service restarted', 'success');
      } else {
        const msg = await enrollErrorMessage(res);
        toast(msg, 'error', 5000);
      }
    } catch (err) {
      console.error('AI restart failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
    }
    setAiRestarting(false);
  };

  // Force-stop an orphaned AI process. GET /api/ai/process sets orphan=true
  // when port 5174 is held by an AI child the current server run does not
  // supervise (one that survived a server restart); DELETE /api/ai/process
  // stops whatever PID holds the port. Confirmed like remove-face, then the
  // process snapshot refreshes so the control disappears with the orphan.
  // No finally block here either (see handleRestartAi): the flag clears and
  // the refresh runs after the try/catch on every path.
  const handleForceStopOrphan = async () => {
    if (killingOrphan) return;
    if (!isAdmin || !session?.access_token) {
      toast('Stopping the AI process is admin-only.', 'error');
      return;
    }
    const ok = window.confirm(
      'Force stop the orphaned AI process? The camera stays offline until the AI service is started again.',
    );
    if (!ok) return;
    setKillingOrphan(true);
    try {
      const res = await fetch(aiUrl('/api/ai/process'), {
        method: 'DELETE',
        headers: apiHeaders(),
      });
      if (res.ok) {
        toast('Orphaned AI process stopped.', 'success');
      } else {
        const msg = await enrollErrorMessage(res);
        toast(msg, 'error', 5000);
      }
    } catch (err) {
      console.error('orphan force stop failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
    }
    setKillingOrphan(false);
    setProcRefreshTick(t => t + 1);
  };

  const handleStartEnrollment = async () => {
    if (!enrollStudentId) {
      toast('Pick a student first.', 'error');
      return;
    }
    if (consentStatusFor(enrollStudentId) !== 'granted') {
      toast('This student\u2019s parent has not granted biometric consent.', 'error');
      return;
    }
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }
    const target = studentList.find(s => s.id === enrollStudentId);
    setEnrolling(true);
    setEnrollNotice(null);
    try {
      const res = await fetch(aiUrl('/api/ai/enroll/session'), {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({ student_id: enrollStudentId }),
      });
      if (!res.ok) {
        const msg = await enrollErrorMessage(res);
        toast(msg, 'error', 5000);
        setEnrollNotice(msg);
        setEnrolling(false);
        return;
      }
      const body = await res.json().catch(() => ({}));
      setEnrollSession({
        sessionId: body.session_id,
        studentName: body.student_name || target?.full_name || 'student',
        requiredCaptures: body.required_captures || 5,
      });
      setEnrolling(false);
    } catch (err) {
      console.error('enroll session failed', err);
      const msg = 'Could not reach the server. Is the API running?';
      toast(msg, 'error');
      setEnrollNotice(msg);
      setEnrolling(false);
    }
  };

  // Start a classroom-camera enrollment session for the selected student:
  // the server pauses the recognition camera, a Python capture helper reads
  // the same CAMERA_INDEX source and feeds the enrollment helper, and the
  // ClassroomEnrollment component shows the live preview and pose prompts.
  // Same gates as the browser enrollment (picked pupil, granted consent,
  // admin token); error toasts repeat the server's words, including the
  // 409 "already active" one.
  const handleStartClassroomEnrollment = async () => {
    if (!enrollStudentId) {
      toast('Pick a student first.', 'error');
      return;
    }
    if (consentStatusFor(enrollStudentId) !== 'granted') {
      toast('This student\u2019s parent has not granted biometric consent.', 'error');
      return;
    }
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }
    const target = studentList.find(s => s.id === enrollStudentId);
    setEnrolling(true);
    setEnrollNotice(null);
    try {
      const res = await fetch(aiUrl('/api/ai/enroll/session'), {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({ student_id: enrollStudentId, source: 'classroom' }),
      });
      if (!res.ok) {
        const msg = await enrollErrorMessage(res);
        toast(msg, 'error', 5000);
        setEnrollNotice(msg);
        setEnrolling(false);
        return;
      }
      const body = await res.json().catch(() => ({}));
      setEnrollSession({
        sessionId: body.session_id,
        studentName: body.student_name || target?.full_name || 'student',
        requiredCaptures: body.required_captures || 5,
        source: body.source || 'classroom',
        cameraLabel: body.camera_label || null,
      });
      setEnrolling(false);
    } catch (err) {
      console.error('classroom enroll session failed', err);
      const msg = 'Could not reach the server. Is the API running?';
      toast(msg, 'error');
      setEnrollNotice(msg);
      setEnrolling(false);
    }
  };

  // The camera component finished a full capture set: the server has
  // already replaced the stored face, so refresh the enrolled set and
  // return the card to its idle picker state.
  const handleEnrollSuccess = (message) => {
    setEnrollSession(null);
    setEnrollNotice(null);
    toast(message || `Enrolled ${enrollSession?.studentName || 'student'}.`, 'success', 5000);
    refreshEnrolledFaces();
  };

  const handleEnrollCancel = () => {
    setEnrollSession(null);
    toast('Enrollment cancelled.', 'info');
  };

  const classColorMap = { Bestari: 'b', Bijak: 'r', Cerdik: 'g', Cerdas: 'o', Pandai: 'y' };

  // --- System Settings (Supabase table app_settings, single row id = 1) ---
  // Staff can read the row; only admins may update it (RLS). Non-admins get
  // the form disabled with no Save/Reset buttons.
  const [settingsForm, setSettingsForm] = useState(SETTINGS_DEFAULTS);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsError, setSettingsError] = useState(null);
  const [settingsSaving, setSettingsSaving] = useState(false);
  // Read-only marker for the Parent Emails section: the date the absence
  // digest was last sent (absence_email_last_sent). Kept out of settingsForm
  // because it is not editable — Reset Defaults must not wipe it. null when
  // the digest has never run or the column is absent from the row.
  const [digestLastSent, setDigestLastSent] = useState(null);
  // 'Run digest now' (POST /api/digest/run): confirm dialog, in-flight flag
  // and the normalized result of the last manual run (see
  // readDigestRunResult). Result stays visible until the next run.
  const [digestConfirmOpen, setDigestConfirmOpen] = useState(false);
  const [digestRunning, setDigestRunning] = useState(false);
  const [digestResult, setDigestResult] = useState(null);
  // F9: sending-status light under the Parent absence emails line, same
  // logic as the AdminExports card. status 'loading' | 'ok' | 'failed';
  // mode is the GET /api/digest/mode answer ('smtp' = real sending).
  const [digestLight, setDigestLight] = useState({ status: 'loading', mode: null });

  useEffect(() => {
    // loading starts true and the effect runs once — no synchronous resets
    // needed here.
    let cancelled = false;
    supabase
      .from('app_settings')
      .select('school_name, late_cutoff, det_size, match_threshold, autorestart_ai, classroom_label, absence_email_enabled, absence_email_cutoff, absence_email_last_sent')
      .eq('id', 1)
      .maybeSingle()
      .then(({ data, error: queryError }) => {
        if (cancelled) return;
        if (queryError) {
          console.error('AdminPanel: failed to load app_settings', queryError);
          setSettingsError(queryError);
        } else if (data) {
          setSettingsForm({
            school_name: data.school_name ?? SETTINGS_DEFAULTS.school_name,
            // Postgres `time` comes back as 'HH:MM:SS'; the time input on a
            // 60s step only accepts 'HH:MM'.
            late_cutoff: (data.late_cutoff || SETTINGS_DEFAULTS.late_cutoff).slice(0, 5),
            det_size: data.det_size ?? SETTINGS_DEFAULTS.det_size,
            match_threshold: data.match_threshold ?? SETTINGS_DEFAULTS.match_threshold,
            classroom_label: data.classroom_label ?? SETTINGS_DEFAULTS.classroom_label,
            autorestart_ai: data.autorestart_ai ?? SETTINGS_DEFAULTS.autorestart_ai,
            absence_email_enabled: data.absence_email_enabled ?? SETTINGS_DEFAULTS.absence_email_enabled,
            absence_email_cutoff: (data.absence_email_cutoff || SETTINGS_DEFAULTS.absence_email_cutoff).slice(0, 5),
          });
          setDigestLastSent(data.absence_email_last_sent ?? null);
        }
        // No row yet → keep the defaults in the form; saving will report
        // honestly that the record is missing from the database until
        // migration 0005 seeds it.
        setSettingsLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  // F9: read the sending mode once the session token is known, so the
  // System Settings light tells the truth about real vs practice sending.
  // All setStates run inside the async callbacks (never in the effect body)
  // and the cancelled flag drops a late response after unmount.
  useEffect(() => {
    let cancelled = false;
    const token = session?.access_token;
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    fetch(apiUrl('/api/digest/mode'), { headers })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (cancelled) return;
        if (d && typeof d.mode === 'string') setDigestLight({ status: 'ok', mode: d.mode });
        else setDigestLight({ status: 'failed', mode: null });
      })
      .catch(() => {
        if (cancelled) return;
        setDigestLight({ status: 'failed', mode: null });
      });
    return () => { cancelled = true; };
  }, [session?.access_token]);

  const handleSaveSettings = async () => {
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      return;
    }
    if (!settingsForm.school_name.trim()) {
      toast('School name cannot be empty.', 'error');
      return;
    }
    setSettingsSaving(true);
    const payload = {
      school_name: settingsForm.school_name.trim(),
      late_cutoff: settingsForm.late_cutoff || SETTINGS_DEFAULTS.late_cutoff,
      det_size: Number(settingsForm.det_size),
      match_threshold: Number(settingsForm.match_threshold),
      classroom_label: settingsForm.classroom_label,
      autorestart_ai: Boolean(settingsForm.autorestart_ai),
      absence_email_enabled: Boolean(settingsForm.absence_email_enabled),
      absence_email_cutoff: settingsForm.absence_email_cutoff || SETTINGS_DEFAULTS.absence_email_cutoff,
    };
    const { data, error: updateError } = await supabase
      .from('app_settings')
      .update(payload)
      .eq('id', 1)
      .select();
    setSettingsSaving(false);
    if (updateError) {
      console.error('AdminPanel: failed to save app_settings', updateError);
      toast("Couldn't save settings. Only admins can change them.", 'error');
      return;
    }
    if (!data || data.length === 0) {
      toast('Settings were not saved — the settings record is missing from the database.', 'error', 5000);
      return;
    }
    setSettingsForm({ ...payload });
    toast('Settings saved.', 'success');
  };

  // Reset puts the migration defaults back into the form only — nothing is
  // written until the operator clicks Save Settings.
  const handleResetSettings = () => {
    setSettingsForm({ ...SETTINGS_DEFAULTS });
    toast('Form reset to defaults. Click Save Settings to keep them.', 'info');
  };

  // --- Parent absence email digest: manual run (POST /api/digest/run) ---
  // Admin-only server endpoint; this sends real emails once a sending
  // password is configured, so it sits behind the same confirm-dialog
  // pattern as the delete-user action.
  const handleCancelDigestRun = () => {
    if (digestRunning) return;
    setDigestConfirmOpen(false);
  };

  const handleRunDigest = async () => {
    if (!session?.access_token) {
      toast('You must be signed in as an admin to do that.', 'error');
      setDigestConfirmOpen(false);
      return;
    }

    setDigestRunning(true);
    setDigestResult(null);
    try {
      const res = await fetch(apiUrl('/api/digest/run'), {
        method: 'POST',
        headers: apiHeaders(),
      });

      if (!res.ok) {
        const msg = await parseApiError(res);
        toast(msg, 'error');
        setDigestRunning(false);
        setDigestConfirmOpen(false);
        return;
      }

      const body = await res.json().catch(() => null);
      setDigestResult(readDigestRunResult(body));
      setDigestRunning(false);
      setDigestConfirmOpen(false);
      toast(body?.dryRun === true || body?.dry_run === true
        ? 'Digest dry run finished — no email was sent.'
        : 'Digest sent.', 'success');
    } catch (err) {
      console.error('digest run failed', err);
      toast('Could not reach the server. Is the API running?', 'error');
      setDigestRunning(false);
      setDigestConfirmOpen(false);
    }
  };

  // Server uptime from GET /api/health uptimeSeconds, e.g. '4h 12m'.
  const formatUptime = (secs) => {
    if (secs == null || !Number.isFinite(secs) || secs < 0) return '—';
    const totalMinutes = Math.floor(secs / 60);
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${Math.floor(secs)}s`;
  };

  // F10: the stored ai_models accuracy figure has no measured basis, so the
  // overview card no longer quotes it; it says so instead. The AI tab's
  // per-model rows and the chart still show the stored numbers for reference.

  // 'Model Accuracy Over Time' series built from the real ai_models rows:
  // x = deployed date, y = accuracy. Oldest first so the line reads left to
  // right through time.
  const accuracyHistory = useMemo(() => (
    aiModels
      .filter(m => m.deployed_at && m.accuracy != null)
      .slice()
      .reverse()
      .map((m) => {
        const d = new Date(m.deployed_at);
        return {
          date: Number.isNaN(d.getTime())
            ? (m.version || '?')
            : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
          accuracy: Math.round(Number(m.accuracy) * 100) / 100,
        };
      })
  ), [aiModels]);

  // Y axis padded ±2 points around the real data, clamped to 0–100.
  const accuracyDomain = useMemo(() => {
    if (accuracyHistory.length === 0) return [0, 100];
    const values = accuracyHistory.map(p => p.accuracy);
    return [
      Math.max(0, Math.floor(Math.min(...values) - 2)),
      Math.min(100, Math.ceil(Math.max(...values) + 2)),
    ];
  }, [accuracyHistory]);

  // Auto-restart status for the AI tab line: prefer the live value from
  // GET /api/ai/process; fall back to the settings row the toggle writes.
  const autoRestartOn = aiProcDetail.autorestartEnabled != null
    ? aiProcDetail.autorestartEnabled
    : Boolean(settingsForm.autorestart_ai);

  // F9 light: green only for the real sending modes, yellow for practice
  // mode, red when the status could not be read at all (same wording and
  // defaults as the AdminExports card).
  let digestLightKind = 'yellow';
  let digestLightText = 'Practice mode: emails are only logged';
  if (digestLight.status === 'loading') {
    digestLightText = 'Checking the sending status';
  } else if (digestLight.status === 'failed') {
    digestLightKind = 'red';
    digestLightText = 'Could not read the sending status.';
  } else if (digestLight.mode === 'smtp' || digestLight.mode === 'live') {
    digestLightKind = 'green';
    digestLightText = 'Emails are really sending';
  }

  // F8: homeroom candidates for the deactivate dialog's selects: every
  // active teacher except the one being deactivated (the status route
  // rejects them as a replacement), plus None in each select.
  const reassignCandidates = deactivateDialog
    ? teacherProfiles.filter(t => t.is_active !== false && t.id !== deactivateDialog.user.id)
    : [];

  const overviewStats = [
    { label: 'Total Users', value: profiles.length, icon: Users, variant: 's-blue', tape: 'tl' },
    { label: 'Active Cameras', value: aiProcRunning ? 1 : 0, icon: Wifi, variant: 's-green', tape: 'tr' },
    { label: 'System Uptime', value: serverOnline === false ? 'Offline' : formatUptime(uptimeSeconds), icon: Server, variant: 's-yellow', tape: 'bl' },
    { label: 'AI Accuracy', value: 'Not measured', sub: 'The stored figure has no measured basis', wordValue: true, icon: Cpu, variant: 's-orange', tape: 'br' },
  ];

  // parent has no dedicated badge style; badge-info (blue, index.css) keeps it
  // distinct from teacher's badge-teacher green without new CSS.
  const roleBadge = { admin: 'badge-admin', teacher: 'badge-teacher', parent: 'badge-info' };
  const avatarColors = ['r', 'y', 'g', 'o', 'k'];

  // --- formatters ---
  // (formatTimestamp went with the old logs tab; the audit screen formats
  // its own timestamps.)

  const formatDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
  };

  const getInitials = (name) => (name || '?').split(' ').map(n => n[0]).filter(Boolean).join('').slice(0, 2).toUpperCase();

  return (
    <div className="admin-page">
      <div className="page-header">
        <h1>
          <span className="word k">Admin</span> <span className="word r">Panel</span>
        </h1>
      </div>

      {/* OVERVIEW STATS */}
      <div className="grid-4 admin-section-gap">
        {overviewStats.map((s, i) => (
          <div key={i} className={`stat-card ${s.variant} reveal reveal-${(i % 5) + 1}`}>
            <span className={`tape ${s.tape}`} />
            <div className="icon-box"><s.icon size={22} /></div>
            <div className="stat-info">
              <h3 className={s.wordValue ? 'admin-stat-word' : undefined}>{s.value}</h3>
              {s.sub && <span className="admin-stat-sub">{s.sub}</span>}
              <p>{s.label}</p>
            </div>
          </div>
        ))}
      </div>

      {/* TABS */}
      <div className="admin-tabs">
        {[
          { key: 'users', label: 'User Management', icon: UserCog, color: 'r' },
          { key: 'consents', label: 'Consents', icon: FileCheck, color: 'o' },
          { key: 'exports', label: 'Exports', icon: Download, color: 'b' },
          { key: 'settings', label: 'System Settings', icon: Settings, color: 'b' },
          { key: 'logs', label: 'Audit Logs', icon: Activity, color: 'g' },
          { key: 'ai', label: 'AI Model Status', icon: Shield, color: 'o' },
          { key: 'faces', label: 'Face Registration', icon: ScanFace, color: 'k' },
        ].map(t => (
          <button
            key={t.key}
            className={`admin-tab tab-${t.color} ${tab === t.key ? 'active' : ''}`}
            onClick={() => handleTabClick(t.key)}
          >
            <t.icon size={16} /> {t.label}
          </button>
        ))}
      </div>

      {/* USERS TAB */}
      {tab === 'users' && (
        <div className="card admin-card admin-users-card">
          <span className="tape tl" />
          <div className="card-header">
            <div>
              <h2>Users</h2>
            </div>
            <div className="admin-users-header-controls">
              {/* F7: search filters the loaded list by name, email or phone;
                  it composes with the role filter and the sort. */}
              <div className="admin-search-group">
                <label htmlFor="admin-user-search">Search users</label>
                <input
                  id="admin-user-search"
                  type="text"
                  placeholder="Name, email or phone"
                  value={userSearch}
                  onChange={e => handleSearchChange(e.target.value)}
                />
              </div>
              <div className="face-filter-group">
                <Filter size={16} />
                <select value={roleFilter} onChange={e => handleRoleFilter(e.target.value)}>
                  <option value="all">All Roles</option>
                  <option value="admin">Admin</option>
                  <option value="teacher">Teacher</option>
                  <option value="parent">Parent</option>
                </select>
              </div>
              {isAdmin && (
                <button className="btn btn-yellow" onClick={handleOpenAddUser}><Plus size={16} /> Add User</button>
              )}
            </div>
          </div>
          {profilesLoading ? (
            <SkeletonTable rows={6} cols={6} />
          ) : profilesError ? (
            <div className="empty-state admin-empty">Could not load users. Please try again.</div>
          ) : (
            /* RS-C: the users table keeps its natural ~660px width at phone
               sizes, which used to escape the ~302px card entirely. The
               wrapper scrolls it inside the card instead — same pattern as
               the Students and Dashboard tables — so the ACTION buttons stay
               reachable via the in-card scroll. */
            <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="sortable" onClick={() => handleSort('full_name')}>User {renderSortIcon('full_name')}</th>
                  <th className="sortable" onClick={() => handleSort('role')}>Role {renderSortIcon('role')}</th>
                  <th>Status</th>
                  <th>Phone</th>
                  <th>Email</th>
                  {isAdmin && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {paginatedUsers.length === 0 ? (
                  <tr><td colSpan={isAdmin ? 6 : 5} className="empty-state">No users match.</td></tr>
                ) : (
                  paginatedUsers.map((u, i) => (
                    <tr key={u.id}>
                      <td>
                        <div className="admin-user-cell">
                          {u.avatar_url ? (
                            <img src={u.avatar_url} alt={u.full_name} className={`avatar ${avatarColors[i % avatarColors.length]}`} />
                          ) : (
                            <div className={`avatar ${avatarColors[i % avatarColors.length]}`}>{getInitials(u.full_name)}</div>
                          )}
                          <span className="admin-user-name-stack">
                            {u.full_name || '—'}
                            {u.role === 'parent' && (() => {
                              const children = Array.isArray(u.children) ? u.children : [];
                              return children.length === 0 ? (
                                <span className="admin-user-children-none">No child linked</span>
                              ) : (
                                <span className="admin-user-children">
                                  Parent of: {children.map(child => `${child.full_name} (${child.year}${child.class_name ? ` ${child.class_name}` : ''})`).join(', ')}
                                </span>
                              );
                            })()}
                          </span>
                        </div>
                      </td>
                      <td><span className={`badge ${roleBadge[u.role] || 'badge-teacher'}`}>{(u.role || '').charAt(0).toUpperCase() + (u.role || '').slice(1)}</span></td>
                      {/* F8: account status; the is_active field is missing on
                          databases without migration 0024, which counts as
                          active (same fallback the status route applies). */}
                      <td>
                        <span className={`badge ${u.is_active === false ? 'admin-badge-inactive' : 'admin-badge-active'}`}>
                          {u.is_active === false ? 'Deactivated' : 'Active'}
                        </span>
                      </td>
                      <td className="mono">{u.phone || '—'}</td>
                      <td className="mono admin-cell-email">{u.email || '—'}</td>
                      {isAdmin && (
                        <td>
                          <div className="admin-action-btns">
                            <button
                              className="btn btn-outline btn-icon"
                              onClick={() => handleOpenEditUser(u)}
                              aria-label={`Edit ${u.full_name || 'user'}`}
                            >
                              <Edit3 size={14} />
                            </button>
                            <button
                              className="btn btn-outline admin-btn-nowrap"
                              onClick={() => handleOpenResetPassword(u)}
                              aria-label={`Reset password for ${u.full_name || 'user'}`}
                            >
                              <KeyRound size={14} /> Reset password
                            </button>
                            {authUser?.id !== u.id && (
                              <button
                                className="btn btn-danger btn-icon"
                                onClick={() => handleOpenDeleteUser(u)}
                                aria-label={`Delete ${u.full_name || 'user'}`}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                            {/* F8: leaver controls, never on the admin's own
                                row (the status route rejects self changes). */}
                            {authUser?.id !== u.id && (u.is_active === false ? (
                              <button
                                className="btn btn-outline admin-btn-nowrap"
                                onClick={() => handleOpenReactivate(u)}
                              >
                                <Power size={14} /> Reactivate
                              </button>
                            ) : (
                              <button
                                className="btn btn-danger admin-btn-nowrap"
                                onClick={() => handleOpenDeactivate(u)}
                              >
                                <Power size={14} /> Deactivate
                              </button>
                            ))}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            </div>
          )}
          {!profilesLoading && !profilesError && totalUserPages > 1 && (
            <Pagination currentPage={userPage} totalPages={totalUserPages} onPageChange={setUserPage} />
          )}
        </div>
      )}

      {/* SETTINGS TAB */}
      {tab === 'settings' && (
        <div className="card admin-card admin-settings-card">
          <span className="tape tr" />
          <div className="card-header">
            <div>
              <h2>System Settings</h2>
            </div>
          </div>
          {settingsLoading ? (
            <div className="admin-loading-block">
              <div className="skeleton-line w-40" />
              <div className="skeleton-line w-60" />
              <div className="skeleton-line w-30" />
              <div className="skeleton-line w-60" />
            </div>
          ) : settingsError ? (
            <div className="empty-state admin-empty">Could not load settings. Please try again.</div>
          ) : (
            <>
              <div className="settings-grid">
                <div className="settings-section">
                  <h3>School</h3>
                  <div className="form-group">
                    <label>School Name</label>
                    <input
                      type="text"
                      value={settingsForm.school_name}
                      onChange={e => setSettingsForm(f => ({ ...f, school_name: e.target.value }))}
                      disabled={!isAdmin || settingsSaving}
                    />
                  </div>
                  <div className="form-group">
                    <label>Late Cutoff</label>
                    <input
                      type="time"
                      value={settingsForm.late_cutoff}
                      onChange={e => setSettingsForm(f => ({ ...f, late_cutoff: e.target.value }))}
                      disabled={!isAdmin || settingsSaving}
                    />
                  </div>
                </div>

                <div className="settings-section">
                  <h3>Recognition</h3>
                  <div className="form-group">
                    <label>Detection Size</label>
                    <select
                      value={settingsForm.det_size}
                      onChange={e => setSettingsForm(f => ({ ...f, det_size: Number(e.target.value) }))}
                      disabled={!isAdmin || settingsSaving}
                    >
                      {DET_SIZE_OPTIONS.map(size => <option key={size} value={size}>{size}</option>)}
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Match Threshold</label>
                    <input
                      type="range"
                      min="0.3"
                      max="0.6"
                      step="0.01"
                      className="admin-range"
                      value={settingsForm.match_threshold}
                      onChange={e => setSettingsForm(f => ({ ...f, match_threshold: Number(e.target.value) }))}
                      disabled={!isAdmin || settingsSaving}
                    />
                    <div className="admin-range-labels">
                      <span>30%</span>
                      <span>{Math.round(settingsForm.match_threshold * 100)}% (current)</span>
                      <span>60%</span>
                    </div>
                  </div>
                </div>

                <div className="settings-section">
                  <h3>AI Service</h3>
                  <div className="form-group">
                    <label className="admin-check">
                      <input
                        type="checkbox"
                        checked={Boolean(settingsForm.autorestart_ai)}
                        onChange={e => setSettingsForm(f => ({ ...f, autorestart_ai: e.target.checked }))}
                        disabled={!isAdmin || settingsSaving}
                      />
                      <span>Restart AI automatically after a crash</span>
                    </label>
                    <p className="admin-check-note">
                      A crashed AI service is started again after 3 seconds.
                      GPU refusals are never retried, and the server allows at
                      most 5 restarts in any 10 minutes.
                    </p>
                  </div>
                  <div className="form-group">
                    <label>Classroom label</label>
                    <input
                      type="text"
                      value={settingsForm.classroom_label}
                      onChange={e => setSettingsForm(f => ({ ...f, classroom_label: e.target.value }))}
                      disabled={!isAdmin || settingsSaving}
                    />
                    <p className="admin-check-note">
                      Stamped on attendance and engagement data from this camera.
                    </p>
                  </div>
                </div>

                <div className="settings-section">
                  <h3>Parent Emails</h3>
                  <div className="form-group">
                    <label className="admin-check">
                      <input
                        type="checkbox"
                        checked={Boolean(settingsForm.absence_email_enabled)}
                        onChange={e => setSettingsForm(f => ({ ...f, absence_email_enabled: e.target.checked }))}
                        disabled={!isAdmin || settingsSaving}
                      />
                      <span>Parent absence emails</span>
                    </label>
                    {/* F9: sending-status light, same logic and wording as
                        the AdminExports card (green = real sending, yellow
                        = practice mode, red = status unreadable). */}
                    <p className="admin-digest-light" role="status">
                      <span className={`admin-digest-dot is-${digestLightKind}`} aria-hidden="true" />
                      {digestLightText}
                    </p>
                    <p className="admin-check-note">
                      Each school day at the send time, every parent linked to
                      an absent child gets one email listing that day's
                      absences. Until a sending account is configured, a
                      manual run only reports what would be sent.
                    </p>
                  </div>
                  <div className="form-group">
                    <label>Daily send time</label>
                    <input
                      type="time"
                      value={settingsForm.absence_email_cutoff}
                      onChange={e => setSettingsForm(f => ({ ...f, absence_email_cutoff: e.target.value }))}
                      disabled={!isAdmin || settingsSaving}
                    />
                  </div>
                  {digestLastSent != null && (
                    <div className="form-group">
                      <label>Last digest sent</label>
                      <p className="admin-check-note">{formatDate(digestLastSent)}</p>
                    </div>
                  )}
                  {isAdmin && (
                    <div className="form-group">
                      <button
                        className="btn btn-outline"
                        onClick={() => setDigestConfirmOpen(true)}
                        disabled={digestRunning || settingsSaving}
                      >
                        Run digest now
                      </button>
                      <p className="admin-check-note">
                        Sends today's digest immediately, outside the daily
                        schedule.
                      </p>
                      {digestResult && (
                        <p className="digest-run-result">
                          {digestResult.dryRun
                            ? `Dry run — would email ${digestResult.recipients ?? '?'} parent(s) today. No email sent: configure the sending account to go live.`
                            : `Digest sent to ${digestResult.sent ?? '?'} parent(s).`}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <p className="settings-hint">
                Recognition settings apply the next time the AI service starts;
                late cutoff applies to new AI check-ins.
              </p>
              <div className="admin-settings-footer">
                {!isAdmin && (
                  <p className="settings-readonly-note">Viewing only — ask an admin to change these.</p>
                )}
                {isAdmin && (
                  <>
                    <button className="btn btn-outline" onClick={handleResetSettings} disabled={settingsSaving}>Reset Defaults</button>
                    <button className="btn btn-green" onClick={handleSaveSettings} disabled={settingsSaving}>
                      {settingsSaving ? 'Saving...' : 'Save Settings'}
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* LOGS TAB: the client-side list moved to its own screen (S3),
          which fetches GET /api/admin/audit-logs itself. */}
      {tab === 'logs' && !isAdmin && (
        <div className="card admin-card admin-locked-card">
          <span className="tape bl" />
          <div className="admin-locked-body">
            <div className="admin-locked-icon"><Lock size={28} /></div>
            <h2>Admin access required</h2>
            <p>
              This area is restricted to administrators. Contact the school
              admin if you need access.
            </p>
          </div>
        </div>
      )}
      {tab === 'logs' && isAdmin && <AdminAuditLogs />}

      {/* AI TAB */}
      {tab === 'ai' && !isAdmin && (
        <div className="card admin-card admin-locked-card">
          <span className="tape tr" />
          <div className="admin-locked-body">
            <div className="admin-locked-icon"><Lock size={28} /></div>
            <h2>Admin access required</h2>
            <p>
              This area is restricted to administrators. Contact the school
              admin if you need access.
            </p>
          </div>
        </div>
      )}
      {tab === 'ai' && isAdmin && (
        <div>
          {/* Live AI process line (GET /api/ai/process): running state and
              crash auto-restart status, plus the force-stop control when an
              unsupervised AI child is holding the camera port. */}
          <div className="card admin-card ai-process-card">
            <span className="tape tl" />
            <div className="ai-process-row">
              <span className={`ai-status-indicator ${aiProcRunning ? '' : 'is-stopped'}`} />
              <span className="ai-process-text">
                AI process: <strong>{aiProcRunning ? 'Running' : 'Stopped'}</strong>
              </span>
              <span className="ai-process-status mono">
                {`Auto-restart: ${autoRestartOn ? 'ON' : 'OFF'}${aiProcDetail.autorestartsRecent != null ? ` (${aiProcDetail.autorestartsRecent} recent)` : ''}`}
              </span>
              {aiProcDetail.orphan && (
                <div className="ai-orphan-box">
                  {aiProcDetail.note && <p className="ai-orphan-note">{aiProcDetail.note}</p>}
                  <button className="btn btn-danger" onClick={handleForceStopOrphan} disabled={killingOrphan}>
                    <Power size={14} /> {killingOrphan ? 'Stopping...' : 'Force stop orphaned AI'}
                  </button>
                </div>
              )}
            </div>
          </div>
          {modelsLoading ? (
            <div className="ai-status-grid">
              <div className="card admin-card"><div className="skeleton-line w-40" /><div className="skeleton-line w-60" /><div className="skeleton-line w-30" /></div>
              <div className="card admin-card"><div className="skeleton-line w-40" /><div className="skeleton-line w-60" /><div className="skeleton-line w-30" /></div>
              <div className="card admin-card"><div className="skeleton-line w-40" /><div className="skeleton-line w-60" /><div className="skeleton-line w-30" /></div>
            </div>
          ) : modelsError ? (
            <div className="card admin-card"><div className="empty-state admin-empty">Could not load AI models. Please try again.</div></div>
          ) : aiModels.length === 0 ? (
            <div className="card admin-card"><div className="empty-state admin-empty">No AI models found.</div></div>
          ) : (
            <div className="ai-status-grid">
              {aiModels.map((m, i) => {
                const tapes = ['tl', 'tr', 'br', 'bl'];
                const accuracyPct = m.accuracy != null ? Math.round(Number(m.accuracy) * 100) / 100 : null;
                const statusKey = (m.status || 'unknown').toLowerCase();
                return (
                  <div key={m.id} className="card admin-card ai-card-active">
                    <span className={`tape ${tapes[i % tapes.length]}`} />
                    <div className="ai-status-indicator" />
                    <h3>{m.name || 'Untitled Model'}</h3>
                    <p>Status: <strong className={`ai-status-${statusKey}`}>{(m.status || 'Unknown').charAt(0).toUpperCase() + (m.status || 'unknown').slice(1)}</strong></p>
                    <small className="mono">{m.version ? `${m.version} ` : ''}&bull; Deployed: {formatDate(m.deployed_at)}</small>
                    {accuracyPct != null && (
                      <div className="ai-metric admin-section-gap">
                        <span>Accuracy</span>
                        <div className="progress-bar"><div className="progress-fill fill-green" style={{ width: `${Math.min(100, accuracyPct)}%` }} /></div>
                        <strong className="mono">{accuracyPct}%</strong>
                      </div>
                    )}
                    <div className="ai-actions">
                      {/* Every card's Restart button drives the same single AI
                          process; aiRestarting keeps them from double-firing. */}
                      <button className="btn btn-outline" onClick={handleRestartAi} disabled={aiRestarting}>
                        <Power size={14} /> {aiRestarting ? 'Restarting...' : 'Restart'}
                      </button>
                      <button className="btn btn-yellow" onClick={handleReenrollFaces}>
                        <ScanFace size={14} /> Re-enroll Faces
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="card admin-card admin-chart-card admin-section-gap">
            <span className="tape tl" />
            <span className="tape tr" />
            <div className="card-header">
              <div>
                <h2>Model Accuracy Over Time</h2>
              </div>
            </div>
            {accuracyHistory.length === 0 ? (
              <div className="empty-state admin-empty">No model accuracy data yet.</div>
            ) : (
              <ResponsiveContainer width="100%" height={280}>
                {/* Right margin keeps the last x-axis label ('30 JUN') clear of
                    the card edge instead of clipping to '3 JU'. */}
                <LineChart data={accuracyHistory} margin={{ top: 8, right: 28, bottom: 0, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(31,26,18,0.18)" />
                  <XAxis dataKey="date" fontSize={12} stroke="#1F1A12" />
                  <YAxis fontSize={12} domain={accuracyDomain} stroke="#1F1A12" />
                  <Tooltip
                    contentStyle={{ background: '#FAF1DA', border: '2px solid #1F1A12', fontFamily: 'Patrick Hand' }}
                    formatter={value => [`${value}%`, 'Accuracy']}
                  />
                  <Line type="monotone" dataKey="accuracy" stroke="#E04A3F" strokeWidth={3} dot={{ fill: '#E04A3F', r: 5, stroke: '#1F1A12', strokeWidth: 1 }} />
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      )}

      {/* FACE REGISTRATION TAB */}
      {tab === 'faces' && (
        <div className="face-reg-section">
          {studentsLoading ? (
            <div className="card admin-card">
              <div className="skeleton-line w-40" />
              <div className="skeleton-line w-60" />
              <div className="skeleton-line w-30" />
              <div className="skeleton-line w-60" />
            </div>
          ) : studentsError ? (
            <div className="card admin-card"><div className="empty-state admin-empty">Could not load students. Please try again.</div></div>
          ) : (
            <>
              {/* Enroll a new face — admin-only */}
              {isAdmin && (
                <div className="card admin-card face-enroll-card" ref={enrollCardRef}>
                  <span className="tape tl" />
                  <div className="card-header">
                    <div>
                      <h2>Enroll a new face</h2>
                    </div>
                  </div>
                  <p className="face-enroll-blurb">
                    Pick a student, then click <strong>Start Enrollment</strong>{' '}
                    (this device's browser camera) or <strong>Enroll from classroom
                    camera</strong> (the camera the recognition uses). Follow the
                    on-screen prompts until the captures finish.
                  </p>
                  <div className="face-enroll-picker">
                    <div className="face-enroll-field">
                      <label className="face-enroll-label" htmlFor="face-enroll-search">Search pupils</label>
                      <input
                        id="face-enroll-search"
                        className="face-enroll-search-input"
                        type="text"
                        placeholder="Name or student number"
                        value={enrollSearch}
                        onChange={e => setEnrollSearch(e.target.value)}
                        disabled={enrolling || Boolean(enrollSession)}
                      />
                    </div>
                    <div className="face-enroll-filters">
                      <div className="face-enroll-field">
                        <label className="face-enroll-label" htmlFor="face-enroll-year">Year</label>
                        <select
                          id="face-enroll-year"
                          className="face-enroll-select"
                          value={enrollYearFilter}
                          onChange={e => handleEnrollYearChange(e.target.value)}
                          disabled={enrolling || Boolean(enrollSession)}
                        >
                          <option value="all">All years</option>
                          {years.map(y => (
                            <option key={y.year_num} value={y.year_num}>Year {y.year_num}</option>
                          ))}
                        </select>
                      </div>
                      <div className="face-enroll-field">
                        <label className="face-enroll-label" htmlFor="face-enroll-class">Class</label>
                        <select
                          id="face-enroll-class"
                          className="face-enroll-select"
                          value={enrollClassFilter}
                          onChange={e => setEnrollClassFilter(e.target.value)}
                          disabled={enrolling || Boolean(enrollSession)}
                        >
                          <option value="all">All classes</option>
                          {enrollClassOptions.map(name => (
                            <option key={name} value={name}>{name}</option>
                          ))}
                        </select>
                      </div>
                      <div className="face-enroll-field">
                        <label className="face-enroll-label" htmlFor="face-enroll-status">Status</label>
                        <select
                          id="face-enroll-status"
                          className="face-enroll-select"
                          value={enrollStatusFilter}
                          onChange={e => setEnrollStatusFilter(e.target.value)}
                          disabled={enrolling || Boolean(enrollSession)}
                        >
                          <option value="all">All statuses</option>
                          <option value="granted">Consent OK</option>
                          <option value="pending">Awaiting consent</option>
                          <option value="refused">Refused</option>
                          <option value="registered">Registered</option>
                          <option value="not_registered">Not registered</option>
                        </select>
                      </div>
                    </div>
                    <div className="face-enroll-list">
                      {enrollPickerStudents.length === 0 ? (
                        <div className="face-enroll-empty">No pupils match.</div>
                      ) : (
                        enrollPickerStudents.map(s => {
                          const consent = consentMap[s.id] || 'pending';
                          const consentBadge = consent === 'granted'
                            ? { cls: 'badge-consent-yes', label: 'Consent OK' }
                            : consent === 'refused'
                              ? { cls: 'badge-consent-no', label: 'Parent refused' }
                              : { cls: 'badge-consent-pending', label: 'Awaiting consent' };
                          const yearClass = s.class_section?.name
                            ? `Year ${s.year_num} ${s.class_section.name}`
                            : `Year ${s.year_num}`;
                          return (
                            <button
                              key={s.id}
                              type="button"
                              className={`face-enroll-option${s.id === enrollStudentId ? ' active' : ''}`}
                              onClick={() => setEnrollStudentId(s.id)}
                              disabled={enrolling || Boolean(enrollSession)}
                            >
                              <span className="face-enroll-option-name">{s.full_name}</span>
                              <span className="face-enroll-option-class accent">{yearClass}</span>
                              <span className={`badge ${consentBadge.cls}`}>{consentBadge.label}</span>
                              <span className={`face-enroll-option-reg mono ${faceStatus[s.id] ? 'reg-yes' : 'reg-no'}`}>
                                {faceStatus[s.id] ? 'Registered' : 'Not registered'}
                              </span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                  <div className="face-enroll-row">
                    <span className={`face-enroll-picked${pickedEnrollStudent ? '' : ' is-empty'}`}>
                      {pickedEnrollLabel}
                    </span>
                    <button
                      className="btn btn-green"
                      onClick={handleStartEnrollment}
                      disabled={enrolling || !enrollStudentId || Boolean(enrollSession) || consentStatusFor(enrollStudentId) !== 'granted'}
                    >
                      <Camera size={16} /> {enrolling ? 'Starting…' : 'Start Enrollment'}
                    </button>
                    <button
                      className="btn btn-outline"
                      onClick={handleStartClassroomEnrollment}
                      disabled={enrolling || !enrollStudentId || Boolean(enrollSession) || consentStatusFor(enrollStudentId) !== 'granted'}
                    >
                      <ScanFace size={16} /> Enroll from classroom camera
                    </button>
                  </div>
                  {enrollNotice && !enrollSession && (
                    <div className="face-enroll-status">
                      <ScanFace size={18} /> {enrollNotice}
                    </div>
                  )}
                  {enrollSession && (enrollSession.source === 'classroom' ? (
                    <ClassroomEnrollment
                      sessionId={enrollSession.sessionId}
                      studentName={enrollSession.studentName}
                      requiredCaptures={enrollSession.requiredCaptures}
                      cameraLabel={enrollSession.cameraLabel}
                      onSuccess={handleEnrollSuccess}
                      onCancel={handleEnrollCancel}
                    />
                  ) : (
                    <EnrollmentCamera
                      sessionId={enrollSession.sessionId}
                      studentName={enrollSession.studentName}
                      requiredCaptures={enrollSession.requiredCaptures}
                      onSuccess={handleEnrollSuccess}
                      onCancel={handleEnrollCancel}
                    />
                  ))}
                </div>
              )}

              {/* Stats */}
              <div className="grid-4 face-stats-row">
                <div className="stat-card s-blue reveal reveal-1">
                  <span className="tape tl" />
                  <div className="icon-box"><Users size={22} /></div>
                  <div className="stat-info"><h3>{totalFaces}</h3><p>Total Students</p></div>
                </div>
                <div className="stat-card s-green reveal reveal-2">
                  <span className="tape tr" />
                  <div className="icon-box"><UserCheck size={22} /></div>
                  <div className="stat-info"><h3>{registeredFaces}</h3><p>Faces Registered</p></div>
                </div>
                <div className="stat-card s-red reveal reveal-3">
                  <span className="tape bl" />
                  <div className="icon-box"><UserX size={22} /></div>
                  <div className="stat-info"><h3>{notRegisteredFaces}</h3><p>Not Registered</p></div>
                </div>
                <div className="stat-card s-yellow reveal reveal-4">
                  <span className="tape br" />
                  <div className="icon-box"><ScanFace size={22} /></div>
                  <div className="stat-info"><h3>{registrationRate}%</h3><p>Registration Rate</p></div>
                </div>
              </div>

              {/* Filters */}
              <div className="card admin-card face-filters-card">
                <span className="tape tl" />
                <div className="face-filters">
                  <div className="face-filter-group">
                    <Filter size={16} />
                    <select value={faceYearFilter} onChange={e => { setFaceYearFilter(e.target.value); setFacePage(1); }}>
                      <option value="all">All Years</option>
                      {years.map(y => <option key={y.year_num} value={y.year_num}>Year {y.year_num}</option>)}
                    </select>
                  </div>
                  <div className="face-filter-group">
                    <select value={faceClassFilter} onChange={e => { setFaceClassFilter(e.target.value); setFacePage(1); }}>
                      <option value="all">All Classes</option>
                      {faceClassNames.map(name => <option key={name} value={name}>{name}</option>)}
                    </select>
                  </div>
                  <div className="face-filter-group">
                    <select value={faceStatusFilter} onChange={e => { setFaceStatusFilter(e.target.value); setFacePage(1); }}>
                      <option value="all">All Status</option>
                      <option value="registered">Registered</option>
                      <option value="not_registered">Not Registered</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Progress Bars */}
              <div className="card admin-card face-progress-card">
                <span className="tape tr" />
                <div className="card-header">
                  <div><h2>Registration Progress</h2></div>
                </div>
                <div className="face-progress-list">
                  {getProgressData().map((g) => (
                    <div key={`${g.year}-${g.class}`} className="face-progress-row">
                      <div className="face-progress-label">
                        <span className="face-progress-year mono">Y{g.year}</span>
                        <span className="face-progress-class" style={{ color: classColorOf(g.class) }}>{g.class}</span>
                      </div>
                      <div className="face-progress-bar-wrap">
                        <div className="progress-bar face-progress-bar">
                          <div
                            className="progress-fill"
                            style={{ width: `${g.pct}%`, background: classColorOf(g.class) }}
                          />
                        </div>
                      </div>
                      <div className="face-progress-fraction mono">
                        {g.registered}/{g.total}
                      </div>
                      <div className={`face-progress-pct mono ${g.pct === 100 ? 'pct-full' : ''}`}>
                        {g.pct}%
                      </div>
                    </div>
                  ))}
                  {getProgressData().length === 0 && (
                    <div className="empty-state admin-empty">No classes match the selected filters.</div>
                  )}
                </div>
              </div>

              {/* Student Cards */}
              <div className="card admin-card face-students-card">
                <span className="tape bl" />
                <div className="card-header">
                  <div><h2>Students</h2></div>
                  <span className="face-count-label mono">{faceFilteredStudents.length} student{faceFilteredStudents.length !== 1 ? 's' : ''}</span>
                </div>
                {paginatedFaceStudents.length === 0 ? (
                  <div className="empty-state admin-empty">No students match the selected filters.</div>
                ) : (
                  <div className="face-student-grid">
                    {paginatedFaceStudents.map(s => {
                      const className = s.class_section?.name || '—';
                      const consent = consentStatusFor(s.id);
                      const consentBadge = consent === 'granted'
                        ? { cls: 'badge-consent-yes', icon: <ShieldCheck size={12} />, label: 'Consent OK' }
                        : consent === 'refused'
                          ? { cls: 'badge-consent-no', icon: <ShieldAlert size={12} />, label: 'Parent refused' }
                          : { cls: 'badge-consent-pending', icon: <ShieldAlert size={12} />, label: 'Awaiting consent' };
                      const canRegister = consent === 'granted';
                      return (
                        <div key={s.id} className={`face-student-card ${faceStatus[s.id] ? 'registered' : 'not-registered'} consent-${consent}`}>
                          <div className="face-student-top">
                            <div className={`avatar ${classColorMap[className] || 'k'}`}>
                              {getInitials(s.full_name)}
                            </div>
                            <div className="face-student-info">
                              <strong>{s.full_name}</strong>
                              <span className="face-student-meta mono">Year {s.year_num} &bull; {className}</span>
                            </div>
                          </div>
                          <div className="face-consent-row">
                            <span className={`badge ${consentBadge.cls}`}>
                              {consentBadge.icon} {consentBadge.label}
                            </span>
                          </div>
                          <div className="face-student-bottom">
                            <span className={`badge ${faceStatus[s.id] ? 'badge-face-reg' : 'badge-face-unreg'}`}>
                              {faceStatus[s.id] ? <><Check size={12} /> Registered</> : <><X size={12} /> Not Registered</>}
                            </span>
                            {/* Belt-and-braces: the route guard already keeps
                                non-admins off this page; hide the enrollment
                                mutation buttons too in case it is relaxed. */}
                            {isAdmin && (faceStatus[s.id] ? (
                              <button className="btn btn-outline btn-face-remove" onClick={() => handleRemoveFace(s)}>
                                <UserX size={14} /> Remove
                              </button>
                            ) : (
                              <button
                                className="btn btn-green btn-face-register"
                                onClick={() => handleRegisterFace(s)}
                                disabled={!canRegister}
                                title={canRegister ? '' : 'Parental consent required before enrolment'}
                              >
                                <Camera size={14} /> Register Face
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {totalFacePages > 1 && (
                  <Pagination currentPage={facePage} totalPages={totalFacePages} onPageChange={setFacePage} />
                )}
              </div>

            </>
          )}
        </div>
      )}

      {/* CONSENTS TAB: the consent chase lists live on their own screen
          (S2), which fetches GET /api/admin/consents itself. */}
      {tab === 'consents' && <AdminConsents />}

      {/* EXPORTS TAB: the CSV/JSON downloads and the sending-status card
          live on their own screen (S4). */}
      {tab === 'exports' && <AdminExports />}

      {/* ADD / EDIT USER MODAL */}
      {showModal && (
        <div className="modal-overlay user-form-modal" onClick={handleCloseModal}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>{modalMode === 'edit' ? 'Edit User' : 'Add New User'}</h2>
              <button className="modal-close-btn" onClick={handleCloseModal} disabled={formSubmitting}><X size={20} /></button>
            </div>
            <div className="form-group">
              <label>Full Name</label>
              <input
                type="text"
                placeholder="Enter full name"
                className={formErrors.name ? 'input-error' : ''}
                value={formName}
                onChange={e => setFormName(e.target.value)}
                disabled={formSubmitting}
              />
              {formErrors.name && <span className="field-error">{formErrors.name}</span>}
            </div>
            <div className="form-group">
              <label>Email</label>
              <input
                type="email"
                placeholder="Enter email"
                className={formErrors.email ? 'input-error' : ''}
                value={formEmail}
                onChange={e => setFormEmail(e.target.value)}
                disabled={formSubmitting}
              />
              {formErrors.email && <span className="field-error">{formErrors.email}</span>}
            </div>
            <div className="admin-form-row-2">
              <div className="form-group">
                <label>Role</label>
                <select value={formRole} onChange={e => setFormRole(e.target.value)} disabled={formSubmitting}>
                  <option value="teacher">Teacher</option>
                  <option value="admin">Admin</option>
                  <option value="parent">Parent</option>
                </select>
              </div>
              <div className="form-group">
                <label>Phone <span className="user-form-hint">(optional)</span></label>
                <input
                  type="tel"
                  placeholder="e.g. 012-3456789"
                  value={formPhone}
                  onChange={e => setFormPhone(e.target.value)}
                  disabled={formSubmitting}
                />
              </div>
            </div>
            {modalMode === 'edit' && (
              <div className="form-group">
                <label>Avatar URL <span className="user-form-hint">(optional)</span></label>
                <input
                  type="url"
                  placeholder="https://..."
                  value={formAvatarUrl}
                  onChange={e => setFormAvatarUrl(e.target.value)}
                  disabled={formSubmitting}
                />
              </div>
            )}
            {modalMode === 'add' && (
              <p className="user-form-note">
                The account is created straight away. After saving, a temporary
                password is shown; hand it to the user so they can sign in. It
                keeps working until an administrator resets it.
              </p>
            )}
            <div className="admin-modal-footer">
              <button className="btn btn-outline" onClick={handleCloseModal} disabled={formSubmitting}>Cancel</button>
              <button className="btn btn-primary" onClick={handleSubmitUser} disabled={formSubmitting}>
                {formSubmitting
                  ? (modalMode === 'edit' ? 'Saving...' : 'Adding...')
                  : (modalMode === 'edit' ? 'Save Changes' : 'Add User')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DELETE USER CONFIRMATION */}
      {userToDelete && (
        <div className="modal-overlay user-delete-modal" onClick={handleCancelDelete}>
          <div className="modal user-delete-modal-card" onClick={e => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Delete User?</h2>
              <button className="modal-close-btn" onClick={handleCancelDelete} disabled={deleting}><X size={20} /></button>
            </div>
            <p className="user-delete-message">
              Delete <strong>{userToDelete.full_name || 'this user'}</strong>? This permanently
              removes their account and all data.
            </p>
            <div className="admin-modal-footer">
              <button className="btn btn-outline" onClick={handleCancelDelete} disabled={deleting}>Cancel</button>
              <button className="btn btn-danger" onClick={handleConfirmDelete} disabled={deleting}>
                {deleting ? 'Deleting...' : 'Delete User'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RESET PASSWORD CONFIRMATION: same compact dialog pattern as the
          delete-user dialog (user-delete-message is reused for the identical
          message typography). The admin may reset any account, including
          their own, so there is no self-check here. */}
      {userToReset && (
        <div className="modal-overlay user-reset-modal" onClick={handleCancelResetPassword}>
          <div className="modal user-reset-modal-card" onClick={e => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Reset password</h2>
              <button className="modal-close-btn" onClick={handleCancelResetPassword} disabled={resetting}><X size={20} /></button>
            </div>
            <p className="user-delete-message">
              Set a new temporary password for <strong>{userToReset.full_name || 'this user'}</strong>? The old password stops working at once.
            </p>
            <div className="admin-modal-footer">
              <button className="btn btn-outline" onClick={handleCancelResetPassword} disabled={resetting}>Cancel</button>
              <button className="btn btn-primary" onClick={handleConfirmResetPassword} disabled={resetting}>
                {resetting ? 'Resetting...' : 'Reset password'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TEMPORARY PASSWORD DIALOG: shared by the reset-password flow and the
          Add User flow. Shown once per issued password; the password sits in
          the mono font with a Copy button (same clipboard pattern as the
          Students page's temporary-password copy). */}
      {tempPasswordDialog && (
        <div className="modal-overlay user-temp-password-modal">
          <div className="modal user-temp-password-modal-card" onClick={e => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Temporary password</h2>
              <button className="modal-close-btn" onClick={handleCloseTempPassword}><X size={20} /></button>
            </div>
            <p className="user-delete-message">
              Temporary password for <strong>{tempPasswordDialog.name}</strong>. Hand it to the user; it is shown only once.
            </p>
            <div className="admin-temp-password-row">
              <code className="admin-temp-password mono">{tempPasswordDialog.password}</code>
              <button type="button" className="btn btn-outline" onClick={handleCopyTempPassword}>
                <Copy size={14} /> {copyPasswordState === 'copied' ? 'Copied' : copyPasswordState === 'failed' ? 'Copy unavailable' : 'Copy'}
              </button>
            </div>
            <div className="admin-modal-footer">
              <button className="btn btn-primary" onClick={handleCloseTempPassword}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* RUN DIGEST CONFIRMATION — same compact dialog pattern as the
          delete-user dialog (user-delete-message is reused for the identical
          message typography); it guards POST /api/digest/run, which sends
          real parent emails once a sending account is configured. */}
      {digestConfirmOpen && (
        <div className="modal-overlay digest-run-modal" onClick={handleCancelDigestRun}>
          <div className="modal digest-run-modal-card" onClick={e => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Run digest now?</h2>
              <button className="modal-close-btn" onClick={handleCancelDigestRun} disabled={digestRunning}><X size={20} /></button>
            </div>
            <p className="user-delete-message">
              Runs today's absence digest immediately. Once a sending account
              is configured this emails <strong>real parents</strong>; until
              then the server only reports a dry run.
            </p>
            <div className="admin-modal-footer">
              <button className="btn btn-outline" onClick={handleCancelDigestRun} disabled={digestRunning}>Cancel</button>
              <button className="btn btn-green" onClick={handleRunDigest} disabled={digestRunning}>
                {digestRunning ? 'Running...' : 'Run Digest'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DEACTIVATE DIALOG (F8): first press tries the plain PATCH; when the
          server answers 409 the dialog grows one homeroom line per class
          and the next press re-sends with the reassign map. Same compact
          dialog pattern as the delete-user dialog. */}
      {deactivateDialog && (
        <div className="modal-overlay user-deactivate-modal" onClick={handleCancelDeactivate}>
          <div className="modal user-delete-modal-card" onClick={e => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Deactivate {deactivateDialog.user.full_name || 'this user'}?</h2>
              <button className="modal-close-btn" onClick={handleCancelDeactivate} disabled={statusBusy}><X size={20} /></button>
            </div>
            <p className="user-delete-message">
              Their records stay. They cannot sign in from now on.
            </p>
            {deactivateDialog.classes.length > 0 && (
              <div className="admin-reassign-block">
                <p className="admin-reassign-title">New homeroom teacher</p>
                <div className="admin-reassign-list">
                  {deactivateDialog.classes.map(c => (
                    <div key={c.id} className="admin-reassign-row">
                      <label htmlFor={`admin-reassign-${c.id}`}>Year {c.year_num} {c.name}</label>
                      <select
                        id={`admin-reassign-${c.id}`}
                        aria-label={`New homeroom teacher for Year ${c.year_num} ${c.name}`}
                        value={reassignSelections[c.id] ?? ''}
                        onChange={e => handleReassignChange(c.id, e.target.value)}
                        disabled={statusBusy}
                      >
                        <option value="">None</option>
                        {reassignCandidates.map(t => (
                          <option key={t.id} value={t.id}>{t.full_name}</option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="admin-modal-footer">
              <button className="btn btn-outline" onClick={handleCancelDeactivate} disabled={statusBusy}>Cancel</button>
              <button className="btn btn-danger" onClick={handleConfirmDeactivate} disabled={statusBusy}>
                {statusBusy ? 'Deactivating...' : 'Deactivate'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REACTIVATE CONFIRMATION (F8): same compact dialog pattern. */}
      {reactivateUser && (
        <div className="modal-overlay user-reactivate-modal" onClick={handleCancelReactivate}>
          <div className="modal user-delete-modal-card" onClick={e => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Reactivate {reactivateUser.full_name || 'this user'}?</h2>
              <button className="modal-close-btn" onClick={handleCancelReactivate} disabled={statusBusy}><X size={20} /></button>
            </div>
            <div className="admin-modal-footer">
              <button className="btn btn-outline" onClick={handleCancelReactivate} disabled={statusBusy}>Cancel</button>
              <button className="btn btn-green" onClick={handleConfirmReactivate} disabled={statusBusy}>
                {statusBusy ? 'Reactivating...' : 'Reactivate'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
