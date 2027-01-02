import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { ToastProvider } from './components/Toast';
import Landing from './pages/Landing';
import Login from './pages/Login';
import DashboardLayout from './layouts/DashboardLayout';
import Dashboard from './pages/Dashboard';
import Students from './pages/Students';
import Reports from './pages/Reports';
import Engagement from './pages/Engagement';
import AdminPanel from './pages/AdminPanel';
import SchoolCalendar from './pages/SchoolCalendar';
import SchoolSetup from './pages/SchoolSetup';
import ParentPortal from './pages/ParentPortal';
import ParentConsent from './pages/ParentConsent';
import ClassDetail from './pages/ClassDetail';
import Attendance from './pages/Attendance';
import TeacherExceptions from './pages/TeacherExceptions';
import MyNotes from './pages/MyNotes';
import TermExport from './pages/TermExport';
import StudentProfile from './pages/StudentProfile';
import ClassComparison from './pages/ClassComparison';
import Camera from './pages/Camera';
import NotFound from './pages/NotFound';
import LegalPage from './pages/legal/LegalPage';
import ProtectedRoute from './components/ProtectedRoute.jsx';

export default function App() {
  return (
    <ToastProvider>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/login" element={<Login />} />
        <Route path="/terms" element={<LegalPage kind="terms" />} />
        <Route path="/privacy" element={<LegalPage kind="privacy" />} />
        <Route path="/biometric-consent" element={<LegalPage kind="biometric" />} />
        <Route path="/parent" element={<ProtectedRoute requireRole="parent"><ParentPortal /></ProtectedRoute>} />
        <Route path="/parent/consent/:studentId" element={<ProtectedRoute requireRole="parent"><ParentConsent /></ProtectedRoute>} />
        <Route path="/dashboard" element={<ProtectedRoute requireRole={['admin', 'teacher']}><DashboardLayout /></ProtectedRoute>}>
          <Route index element={<Dashboard />} />
          <Route path="students" element={<Students />} />
          <Route path="students/:studentId" element={<StudentProfile />} />
          <Route path="reports" element={<Reports />} />
          <Route path="engagement" element={<Engagement />} />
          <Route path="admin" element={<ProtectedRoute requireRole="admin"><AdminPanel /></ProtectedRoute>} />
          <Route path="school-calendar" element={<ProtectedRoute requireRole={['admin', 'teacher']}><SchoolCalendar /></ProtectedRoute>} />
          <Route path="school-setup" element={<ProtectedRoute requireRole="admin"><SchoolSetup /></ProtectedRoute>} />
          <Route path="camera" element={<ProtectedRoute requireRole="teacher"><Camera /></ProtectedRoute>} />
          <Route path="class/:year/:className" element={<ClassDetail />} />
          <Route path="attendance" element={<Attendance />} />
          <Route path="attendance/:year/:className" element={<Attendance />} />
          {/* Teacher pages carry no route guard: each page sends an administrator
              to /dashboard?denied=1 itself, and a teacher-only guard here would
              redirect-loop an administrator. */}
          <Route path="exceptions" element={<TeacherExceptions />} />
          <Route path="notes" element={<MyNotes />} />
          <Route path="term-export" element={<TermExport />} />
          <Route path="comparison" element={<ClassComparison />} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Routes>
    </BrowserRouter>
    </ToastProvider>
  );
}
