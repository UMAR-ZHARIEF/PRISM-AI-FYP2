import { useState, useEffect } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Camera, Eye, EyeOff, CheckCircle, Shield, Zap, ArrowLeft } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { recordTermsAndPrivacyAcceptance } from '../lib/policyAcceptance';
import './Login.css';

const highlights = [
  { icon: CheckCircle, text: 'Real-time AI face recognition attendance' },
  { icon: Shield, text: 'Secure data with encrypted storage' },
  { icon: Zap, text: 'Instant parent notifications' },
];

// Where each role lands after signing in when there's no saved destination.
const ROLE_HOME = { parent: '/parent', admin: '/dashboard', teacher: '/dashboard' };

// Honour a saved destination (set by ProtectedRoute when a signed-in user
// was bounced off a route) only when the signed-in role is allowed to view
// it — otherwise fall back to the role home. Teachers share every /dashboard
// page except the admin panel; admins share every /dashboard page except the
// teacher-only camera page, so a bounced admin lands on their dashboard.
function destinationForRole(pathname, role) {
  const home = ROLE_HOME[role];
  if (!pathname || !pathname.startsWith('/')) return home;
  if (role === 'parent' && (pathname === '/parent' || pathname.startsWith('/parent/'))) {
    return pathname;
  }
  if (role === 'admin' && pathname.startsWith('/dashboard') && !pathname.startsWith('/dashboard/camera')) {
    return pathname;
  }
  if (
    role === 'teacher' &&
    pathname.startsWith('/dashboard') &&
    !pathname.startsWith('/dashboard/admin')
  ) {
    return pathname;
  }
  return home;
}

const DEACTIVATED_MESSAGE = 'This account is deactivated. Ask the school administrator.';

// What to tell a signed-in user who has no usable profile, by profileStatus.
const STRANDED = {
  missing: {
    title: ['Account', 'Pending'],
    subtitle: 'Your account profile could not be loaded.',
    message: 'Your account is not set up yet. Please contact your school administrator.',
  },
  deactivated: {
    title: ['Account', 'Deactivated'],
    subtitle: 'You cannot use PRISM-AI with this account.',
    message: DEACTIVATED_MESSAGE,
  },
  failed: {
    title: ['Connection', 'Problem'],
    subtitle: 'You are signed in, but the page could not finish loading.',
    message: 'Your account could not be loaded. This is probably a connection problem. Check your connection and try again.',
    canRetry: true,
  },
};

export default function Login() {
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const navigate = useNavigate();
  const location = useLocation();
  const {
    session,
    profile,
    profileStatus,
    signIn,
    signOut,
    retryProfile,
    loading,
    profileLoading,
  } = useAuth();

  // When the session ends while a card is showing, the form comes back. Reset
  // it, so it is not stuck on "Signing in…" and does not still hold the
  // password of the user who left.
  const signedIn = Boolean(session);
  const [wasSignedIn, setWasSignedIn] = useState(signedIn);
  if (signedIn !== wasSignedIn) {
    setWasSignedIn(signedIn);
    if (!signedIn) {
      setSubmitting(false);
      setPassword('');
    }
  }

  // Saved by ProtectedRoute when a signed-in user hit a route their role
  // can't view — lets us send them back there after a fresh sign-in.
  const fromPathname = location.state?.from?.pathname;

  // Signed in but the profile carries no role we can route to: there is no
  // safe home for them, so explain instead of redirecting.
  const unassignedRole = Boolean(session && profile && !ROLE_HOME[profile.role]);

  // Signed in without a usable profile: the login form would just sit there
  // doing nothing, so show a card that says why. profileStatus stays null until
  // the first answer, so a normal sign-in does not flash the card, and it is
  // kept during a retry, so the card does not flash back to the form.
  const stranded = session && !loading && !profile ? STRANDED[profileStatus] : undefined;

  // Keep "Signing in…" from a successful sign-in until the redirect, so the
  // form does not flash back to its idle state. An account with no routable
  // role stays on this page, so it gets the button back.
  const busy = submitting && !unassignedRole;

  useEffect(() => {
    if (!session || !profile) return;
    const home = ROLE_HOME[profile.role];
    if (!home) return;
    const destination = destinationForRole(fromPathname, profile.role);
    // A saved destination that this role can't view means the user was just
    // bounced off a route (e.g. teacher -> /dashboard/admin). Land with
    // ?denied=1 so the destination's ProtectedRoute can show the
    // "not available for your role" notice instead of a silent swap.
    const bounced = fromPathname != null && destination !== fromPathname;
    navigate(destination + (bounced ? '?denied=1' : ''), { replace: true });
  }, [session, profile, navigate, fromPathname]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setErrorMessage('');
    if (!agreed) {
      setErrorMessage('You must agree to the Terms of Service and Privacy Policy to continue.');
      return;
    }
    setSubmitting(true);
    const { error } = await signIn(email, password);
    if (error) {
      const friendly = /invalid login credentials/i.test(error.message)
        ? 'Invalid email or password'
        : /^database error granting user$/i.test(error.message)
          ? DEACTIVATED_MESSAGE
          : error.message;
      setErrorMessage(friendly);
      setSubmitting(false);
      return;
    }
    // Sign-in succeeded; record acceptance of current Terms + Privacy.
    // Failures here are non-fatal — the LegalGate component will re-catch
    // unacceptable state on the next navigation. submitting stays true:
    // the redirect effect above takes the user away from this page.
    recordTermsAndPrivacyAcceptance().catch(() => {});
  };

  return (
    <div className="login-page">
      <span className="tape page-tape-tl" />
      <span className="tape page-tape-tr" />

      <div className="login-grid">
        {/* LEFT — brand panel */}
        <aside className="login-aside">
          <div className="login-brand reveal reveal-1">
            <img src="/logo.png" alt="PRISM-AI Logo" className="login-logo-img" />
            <h1>
              <span className="word k">PRISM-AI</span>
            </h1>
            <p>AI Primary School Attendance Management System</p>
          </div>

          <div className="login-highlights reveal reveal-2">
            {highlights.map((h, i) => (
              <div key={i} className="login-highlight">
                <h.icon size={20} />
                <span>{h.text}</span>
              </div>
            ))}
          </div>
        </aside>

        {/* RIGHT — form */}
        <section className="login-form-col">
          {stranded ? (
            <div className="login-form login-stranded">
              <span className="tape tl" />
              <span className="tape tr" />

              <h2>
                <span className="word k">{stranded.title[0]}</span>{' '}
                <span className="word y">{stranded.title[1]}</span>
              </h2>
              <p className="login-subtitle">{stranded.subtitle}</p>

              <p className="login-error" role="alert">
                {stranded.message}
              </p>

              {stranded.canRetry && (
                <button
                  type="button"
                  className="btn btn-primary login-btn login-retry"
                  onClick={retryProfile}
                  disabled={profileLoading}
                  aria-busy={profileLoading}
                >
                  {profileLoading ? 'Trying again…' : 'Try Again'}
                </button>
              )}

              <button
                type="button"
                className={`btn ${stranded.canRetry ? 'btn-outline' : 'btn-primary'} login-btn`}
                onClick={() => signOut()}
              >
                Sign Out
              </button>
            </div>
          ) : (
          <form className="login-form reveal reveal-3" onSubmit={handleSubmit}>
            <span className="tape tl" />
            <span className="tape tr" />

            <h2>
              <span className="word k">Welcome</span> <span className="word y">Back</span>
            </h2>
            <p className="login-subtitle">Sign in to your account to continue</p>

            <div className="form-group">
              <label>Email</label>
              <input
                type="email"
                placeholder="Enter your email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div className="form-group">
              <label>Password</label>
              <div className="password-input">
                <input
                  type={showPassword ? 'text' : 'password'}
                  placeholder="Enter your password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
                <button type="button" className="password-toggle" onClick={() => setShowPassword(!showPassword)} aria-label="Toggle password visibility">
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>

            <div className="login-options">
              <label className="checkbox-label legal-agree">
                <input
                  type="checkbox"
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                  required
                />
                <span>
                  I agree to the{' '}
                  <Link to="/terms" className="pencil-link" target="_blank" rel="noopener noreferrer">Terms of Service</Link>{' '}
                  and{' '}
                  <Link to="/privacy" className="pencil-link" target="_blank" rel="noopener noreferrer">Privacy Policy</Link>
                </span>
              </label>
            </div>

            {(errorMessage || unassignedRole) && (
              <p className="login-error" role="alert">
                {errorMessage || 'Your account is not assigned a role. Contact the school administrator.'}
              </p>
            )}

            <button
              type="submit"
              className="btn btn-primary login-btn"
              disabled={busy}
            >
              {busy ? 'Signing in…' : 'Sign In'}
            </button>

            <p className="login-footer-text">
              <Link to="/" className="pencil-link"><ArrowLeft size={14} style={{ verticalAlign: 'middle' }} /> Back to Home</Link>
            </p>

            <div className="login-legal-links">
              <Link to="/terms" className="pencil-link">Terms</Link>
              <span>•</span>
              <Link to="/privacy" className="pencil-link">Privacy</Link>
              <span>•</span>
              <Link to="/biometric-consent" className="pencil-link">Biometric Notice</Link>
            </div>
          </form>
          )}
        </section>
      </div>
    </div>
  );
}
