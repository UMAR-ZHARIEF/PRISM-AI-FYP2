import { useState, useEffect, useRef, useMemo } from 'react';
import { Link, useLocation, useNavigate, Outlet } from 'react-router-dom';
import {
  LayoutDashboard, Users, FileBarChart, Settings, Bell, Menu, X, LogOut,
  UserCog, ChevronDown, Video, ClipboardCheck, BarChart3, Activity, School, CalendarDays,
  Clock, StickyNote, Download
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import useYears from '../hooks/useYears';
import useClassSections from '../hooks/useClassSections';
import useNotifications from '../hooks/useNotifications';
import { YearContext, ScopeContext } from './dashboardContexts';
import './DashboardLayout.css';
import './WorkspacePolish.css';

const sidebarSections = [
  {
    label: 'Main',
    links: [
      { path: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { path: '/dashboard/camera', label: 'Take Attendance', icon: Video, teacherOnly: true },
    ]
  },
  {
    label: 'Academic',
    links: [
      { path: '/dashboard/students', label: 'Students', icon: Users },
      { path: '/dashboard/reports', label: 'Reports & Analytics', icon: FileBarChart },
      { path: '/dashboard/engagement', label: 'Engagement', icon: Activity },
      { path: '/dashboard/attendance', label: 'Manual Attendance', icon: ClipboardCheck, teacherOnly: true },
      { path: '/dashboard/exceptions', label: 'Late and absent', icon: Clock, teacherOnly: true },
      { path: '/dashboard/notes', label: 'My Notes', icon: StickyNote, teacherOnly: true },
      { path: '/dashboard/term-export', label: 'Term export', icon: Download, teacherOnly: true },
      { path: '/dashboard/school-calendar', label: 'School Calendar', icon: CalendarDays, teacherOnly: true },
      { path: '/dashboard/comparison', label: 'Compare Classes', icon: BarChart3, adminOnly: true },
    ]
  },
  {
    label: 'System',
    adminOnly: true,
    links: [
      { path: '/dashboard/admin', label: 'Admin Panel', icon: UserCog },
      { path: '/dashboard/school-calendar', label: 'School Calendar', icon: CalendarDays },
      { path: '/dashboard/school-setup', label: 'School Setup', icon: School },
    ]
  },
];

// Sidebar highlight rule: exact match for the Dashboard root, prefix match for
// everything else. Class Detail pages (/dashboard/class/...) are a prefix of
// no sidebar path, so they highlight the closest related section, Students.
function isSidebarLinkActive(link, currentPath) {
  if (link.path === '/dashboard') return currentPath === '/dashboard';
  if (link.path === '/dashboard/students') {
    return currentPath.startsWith('/dashboard/students') || currentPath.startsWith('/dashboard/class/');
  }
  return currentPath.startsWith(link.path);
}

export default function DashboardLayout() {
  const [selectedYear, setSelectedYear] = useState(null);
  // The counter rises on every change made in the top bar, so a page that
  // writes the year itself can tell its own write from a later one.
  const [yearChangeCount, setYearChangeCount] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(() => !window.matchMedia('(max-width: 768px)').matches);

  useEffect(() => {
    const mobile = window.matchMedia('(max-width: 768px)');
    const syncNavigation = event => setSidebarOpen(!event.matches);
    mobile.addEventListener('change', syncNavigation);
    return () => mobile.removeEventListener('change', syncNavigation);
  }, []);
  const [notifOpen, setNotifOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  const location = useLocation();
  const navigate = useNavigate();
  const notifRef = useRef(null);
  const userRef = useRef(null);

  const { years, loading: yearsLoading } = useYears();
  const { classSections, loading: sectionsLoading } = useClassSections();
  const { notifications, unreadCount, markAllRead } = useNotifications();
  const { user, profile, signOut } = useAuth();

  const role = profile?.role;
  const isTeacher = role === 'teacher';

  const teacherClassSections = useMemo(() => {
    if (!isTeacher) return [];
    return (classSections || []).filter(s => s.homeroom_teacher_id === profile?.id);
  }, [isTeacher, classSections, profile?.id]);

  const teacherYears = useMemo(() => {
    return Array.from(new Set(teacherClassSections.map(s => s.year_num)));
  }, [teacherClassSections]);

  if (isTeacher && selectedYear !== null && teacherYears.length > 0 && !teacherYears.includes(selectedYear)) {
    setSelectedYear(null);
  }

  // Shared view scope for the pages below (see ScopeContext above). The user's
  // explicit pick wins once made; until then the scope derives from the role:
  // teachers default to 'mine', admins (and any other role) to 'all'. Deriving
  // (instead of a defaulting effect) means the right scope applies the moment
  // the async profile resolves.
  const [scopePick, setScope] = useState(null);
  const scope = scopePick ?? (role === 'teacher' ? 'mine' : 'all');

  const displayName = profile?.full_name || user?.email || 'Staff';
  const avatarInitials = useMemo(() => {
    const source = profile?.full_name || user?.email || '··';
    const parts = source.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '··';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }, [profile, user]);
  const roleLabel = useMemo(() => {
    if (!role) return 'Staff';
    return role.charAt(0).toUpperCase() + role.slice(1);
  }, [role]);

  useEffect(() => {
    const handleClick = (e) => {
      if (notifRef.current && !notifRef.current.contains(e.target)) setNotifOpen(false);
      if (userRef.current && !userRef.current.contains(e.target)) setUserMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  const handleSignOut = async () => {
    setUserMenuOpen(false);
    await signOut();
    navigate('/');
  };

  const getPageTitle = () => {
    const path = location.pathname;
    if (path === '/dashboard') return 'Dashboard';
    if (path.includes('students/') && path !== '/dashboard/students') return 'Student Profile';
    if (path.includes('students')) return 'Students';
    if (path.includes('reports')) return 'Reports & Analytics';
    if (path.includes('engagement')) return 'Engagement';
    if (path.includes('admin')) return 'Admin Panel';
    if (path.includes('camera')) return 'Take Attendance';
    if (path.includes('class/')) return 'Class Detail';
    if (path.includes('attendance')) return 'Manual Attendance';
    if (path.includes('comparison')) return 'Compare Classes';
    if (path.includes('exceptions')) return 'Late and absent';
    if (path.includes('notes')) return 'My Notes';
    if (path.includes('term-export')) return 'Term export';
    return 'Dashboard';
  };

  // The year filter only feeds dashboard pages; admin and camera ignore it.
  const showYearDropdown =
    location.pathname !== '/dashboard/admin' && location.pathname !== '/dashboard/camera';

  // The same Year choices the top bar offers, shared through YearContext so
  // a page's own Year select (the Dashboard attendance card) can never offer
  // a year the top bar does not, and uses the top bar's labels.
  const yearChoices = isTeacher
    ? teacherYears.map(yn => ({
      value: yn,
      label: `Year ${yn} (${teacherClassSections.filter(s => s.year_num === yn).map(s => s.name).join(', ')})`,
    }))
    : years.map(y => ({ value: y.year_num, label: y.label || `Year ${y.year_num}` }));
  const allYearsLabel = isTeacher ? `All My Classes (${teacherClassSections.length})` : 'All Years';
  // False where the top bar shows no select: a teacher with one assigned
  // class (a badge) or none yet, and while a teacher's class list loads.
  const yearChoicesShown = showYearDropdown
    && (isTeacher ? (!sectionsLoading && teacherClassSections.length > 1) : true);

  return (
    <div className="dashboard-layout">
      {sidebarOpen && <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} />}

      <aside className={`sidebar ${sidebarOpen ? 'open' : 'closed'}`}>
        <div className="sidebar-header">
          <Link to="/" className="sidebar-logo">
            <img src="/logo.png" alt="PRISM-AI" className="sidebar-logo-img" />
            {sidebarOpen && <span>PRISM-AI</span>}
          </Link>
          <button className="sidebar-toggle" aria-label={sidebarOpen ? 'Collapse navigation' : 'Expand navigation'} aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(!sidebarOpen)}>
            {sidebarOpen ? <X size={18} /> : <Menu size={18} />}
          </button>
        </div>

        <nav className="sidebar-nav">
          {sidebarSections.map(section => {
            if (section.adminOnly && role !== 'admin') return null;
            return (
              <div key={section.label} className="sidebar-section">
                {sidebarOpen && <span className="sidebar-section-label">{section.label}</span>}
                {section.links.map(link => {
                  if (link.adminOnly && role !== 'admin') return null;
                  if (link.teacherOnly && role !== 'teacher') return null;
                  return (
                    <Link
                      key={link.path}
                      to={link.path}
                      className={`sidebar-link ${isSidebarLinkActive(link, location.pathname) ? 'active' : ''}`}
                      onClick={() => { if (window.matchMedia('(max-width: 768px)').matches) setSidebarOpen(false); }}
                    >
                      <link.icon size={20} />
                      {sidebarOpen && <span>{link.label}</span>}
                    </Link>
                  );
                })}
              </div>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <button type="button" className="sidebar-link sidebar-logout" onClick={handleSignOut}>
            <LogOut size={20} />
            {sidebarOpen && <span>Logout</span>}
          </button>
        </div>
      </aside>

      <div className={`dashboard-main ${sidebarOpen ? '' : 'expanded'}`}>
        <header className="dashboard-topbar">
          <div className="topbar-left">
            <button className="mobile-menu" aria-label="Toggle navigation" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(!sidebarOpen)}>
              <Menu size={20} />
            </button>
            <div className="breadcrumb">
              <Link to="/dashboard">Home</Link>
              <span>/</span>
              <span className="breadcrumb-current">{getPageTitle()}</span>
            </div>
            {/* Topbar year control. While the layout's own class-section list
                is still resolving, render nothing in this slot: the empty list
                would otherwise flash "Class: Assigned" (or "All My Classes (0)")
                before snapping to the real homeroom control. Loaded behaviour
                is unchanged for teachers and admins. */}
            {showYearDropdown && (
              isTeacher ? (
                sectionsLoading ? null : (
                teacherClassSections.length <= 1 ? (
                  <div className="teacher-assigned-badge" title="Your assigned class">
                    <span className="teacher-badge-pill">
                      {teacherClassSections.length === 1
                        ? `Year ${teacherClassSections[0].year_num} ${teacherClassSections[0].name}`
                        : 'No class'}
                    </span>
                  </div>
                ) : (
                  <select
                    className="year-dropdown"
                    value={selectedYear ?? ''}
                    onChange={(e) => { setYearChangeCount(c => c + 1); setSelectedYear(e.target.value ? Number(e.target.value) : null); }}
                  >
                    <option value="">All My Classes ({teacherClassSections.length})</option>
                    {teacherYears.map(yn => {
                      const classesInYear = teacherClassSections
                        .filter(s => s.year_num === yn)
                        .map(s => s.name)
                        .join(', ');
                      return (
                        <option key={yn} value={yn}>
                          Year {yn} ({classesInYear})
                        </option>
                      );
                    })}
                  </select>
                )
                )
              ) : (
                <select
                  className="year-dropdown"
                  value={selectedYear ?? ''}
                  onChange={(e) => { setYearChangeCount(c => c + 1); setSelectedYear(e.target.value ? Number(e.target.value) : null); }}
                  disabled={yearsLoading && years.length === 0}
                >
                  <option value="">{yearsLoading && years.length === 0 ? 'Loading…' : 'All Years'}</option>
                  {years.map(y => (
                    <option key={y.year_num} value={y.year_num}>{y.label || `Year ${y.year_num}`}</option>
                  ))}
                </select>
              )
            )}
          </div>

          <div className="topbar-right">
            <div className="topbar-dropdown" ref={notifRef}>
              <button className="topbar-btn" onClick={() => { setNotifOpen(!notifOpen); setUserMenuOpen(false); }}>
                <Bell size={20} />
                {unreadCount > 0 && <span className="notif-badge">{unreadCount}</span>}
              </button>
              {notifOpen && (
                <div className="dropdown-panel notif-panel">
                  <div className="dropdown-header">
                    <h4>Notifications</h4>
                    <button className="text-btn" onClick={() => markAllRead()}>Mark all read</button>
                  </div>
                  <div className="dropdown-list">
                    {notifications.slice(0, 5).map(n => (
                      <div key={n.id} className={`dropdown-item notif-${n.type}`}>
                        <div className={`notif-dot dot-${n.type}`} />
                        <div>
                          <p>{n.body}</p>
                          <small>{n.created_at ? new Date(n.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''}</small>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="topbar-dropdown" ref={userRef}>
              <button className="topbar-user" onClick={() => { setUserMenuOpen(!userMenuOpen); setNotifOpen(false); }}>
                <div className="avatar">{avatarInitials}</div>
                <div className="user-info">
                  <span className="user-name">{displayName}</span>
                  <small>{roleLabel}</small>
                </div>
                <ChevronDown size={14} />
              </button>
              {userMenuOpen && (
                <div className="dropdown-panel user-panel">
                  <Link to="/dashboard/admin" className="dropdown-item" onClick={() => setUserMenuOpen(false)}>
                    <Settings size={16} /> Settings
                  </Link>
                  <div className="dropdown-divider" />
                  <button type="button" className="dropdown-item text-danger" onClick={handleSignOut}>
                    <LogOut size={16} /> Logout
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        <main className="dashboard-content">
          <YearContext.Provider value={{ selectedYear, setSelectedYear, yearChangeCount, yearChoices, allYearsLabel, yearChoicesShown }}>
            <ScopeContext.Provider value={{ scope, setScope }}>
              <Outlet />
            </ScopeContext.Provider>
          </YearContext.Provider>
        </main>
      </div>
    </div>
  );
}
