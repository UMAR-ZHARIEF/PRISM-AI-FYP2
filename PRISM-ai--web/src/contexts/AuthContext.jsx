import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { endSession, onSessionEndedElsewhere, supabase } from '../lib/supabase';

const AuthContext = createContext(null);

// Fire the "expiring soon" warning this many ms before the token actually
// expires. 5 minutes gives users a reasonable window to save work.
const EXPIRY_WARNING_LEAD_MS = 5 * 60 * 1000;

// Dev-only HMR rule: moving useAuth into its own file would churn many importers late in the round, so the suppression is deliberate.
// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (ctx === null) {
    throw new Error('useAuth must be used within an <AuthProvider>');
  }
  return ctx;
}

// Returns { status, profile }. 'failed' means we got no usable answer (network
// or server error), so the caller learns nothing about the account. 'missing'
// (no row) and 'deactivated' are real answers. Only 'ready' carries a profile.
async function fetchProfile(userId) {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle();
    if (error) return { status: 'failed', profile: null };
    if (!data) return { status: 'missing', profile: null };
    if (data.is_active === false) return { status: 'deactivated', profile: null };
    return { status: 'ready', profile: data };
  } catch {
    return { status: 'failed', profile: null };
  }
}

export default function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [profile, setProfile] = useState(null);
  // What we know about the current user's profile: null (nothing yet), 'ready',
  // 'missing', 'deactivated' or 'failed'. Login uses it to explain a session
  // that has no profile. It only explains: access is decided by `profile`.
  const [profileStatus, setProfileStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  // True while the profile for a just-signed-in session is still being
  // fetched. `loading` only covers the first restore on mount, so without
  // this a fresh sign-in briefly looks like "session but no profile" and
  // Login flashes its "Account Pending" card.
  const [profileLoading, setProfileLoading] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [sessionExpiringSoon, setSessionExpiringSoon] = useState(false);

  // The sign-out that the SDK is still catching up with: a promise, and the
  // user it was for.
  const signOutRef = useRef({ settled: null, userId: null });
  // Holds the latest session in a ref so the warning timer's closure can
  // read it without forcing a re-subscription each render.
  const sessionRef = useRef(null);
  // Timer handle for the "expiring soon" warning so we can clear it on
  // refresh / sign-out.
  const expiryTimerRef = useRef(null);
  // Set by the auth effect, which owns the profile request bookkeeping.
  const retryProfileRef = useRef(null);
  const clearUserRef = useRef(null);

  const clearExpiryTimer = useCallback(() => {
    if (expiryTimerRef.current) {
      clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
  }, []);

  // Re-arm the warning timer whenever the session (and therefore expires_at)
  // changes. Auto-refresh produces a fresh session, so the timer naturally
  // gets pushed out — we never have to detect "the SDK refreshed" explicitly.
  const armExpiryWarning = useCallback(
    (nextSession) => {
      clearExpiryTimer();
      setSessionExpiringSoon(false);

      const expiresAt = nextSession?.expires_at; // unix seconds
      if (!expiresAt) return;

      const msUntilWarning =
        expiresAt * 1000 - Date.now() - EXPIRY_WARNING_LEAD_MS;
      if (msUntilWarning <= 0) {
        // Already inside the warning window; surface immediately.
        setSessionExpiringSoon(true);
        return;
      }
      expiryTimerRef.current = setTimeout(() => {
        // Re-check against the latest session before firing — if a refresh
        // happened between scheduling and firing, the new session's timer
        // will have replaced this one, but belt-and-braces.
        const current = sessionRef.current;
        if (current && current.expires_at === expiresAt) {
          setSessionExpiringSoon(true);
        }
      }, msUntilWarning);
    },
    [clearExpiryTimer],
  );

  useEffect(() => {
    let cancelled = false;
    let profileUserId = null; // user the profile state belongs to
    let lastRequest = 0; // number of the newest profile request
    let lastAnswer = 0; // requests up to this number may no longer set the profile
    let pending = false; // true until the newest profile request settles
    let restored = false; // true once the startup getSession has finished

    // The first load is over only when the stored session has been read and the
    // newest profile request has settled. Startup can send two requests, and
    // ending on the first would show "no profile" while the other is pending.
    const setPending = (next) => {
      pending = next;
      setProfileLoading(next);
      if (restored && !next) setLoading(false);
    };

    // Point the profile state at a user (null = signed out). When the user
    // changes, drop the old profile at once and ignore requests in flight.
    const setProfileUser = (userId) => {
      if (userId === profileUserId) return;
      profileUserId = userId;
      lastAnswer = lastRequest;
      setProfile((prev) => (prev?.id === userId ? prev : null));
      setProfileStatus(null);
    };

    const loadProfile = async (userId) => {
      setProfileUser(userId);
      lastRequest += 1;
      const request = lastRequest;
      setPending(true);
      const result = await fetchProfile(userId);
      if (cancelled) return;
      // A failed refetch keeps the profile we have, so a network blip does not
      // redirect the user and destroy the page. An older answer never replaces
      // a newer one.
      if (request > lastAnswer) {
        if (result.status !== 'failed') {
          lastAnswer = request;
          setProfile(result.profile);
          setProfileStatus(result.status);
        } else if (request === lastRequest) {
          // Keep a real answer if we already have one for this user.
          setProfileStatus((prev) => prev ?? 'failed');
        }
      }
      if (request === lastRequest) setPending(false);
    };

    // `pending` changes at once, unlike state, so a double click sends one request.
    retryProfileRef.current = () => {
      if (profileUserId && !pending) loadProfile(profileUserId);
    };

    // Forget the user. sessionRef is cleared too, so the SIGNED_OUT event that
    // follows a deliberate sign-out is not taken for an expiry.
    const clearUser = () => {
      sessionRef.current = null;
      setSession(null);
      armExpiryWarning(null);
      setProfileUser(null);
      setProfile(null);
      setPending(false);
    };
    const endDeliberately = () => {
      clearUser();
      setSessionExpired(false);
    };
    clearUserRef.current = endDeliberately;
    const stopListeningElsewhere = onSessionEndedElsewhere(endDeliberately);

    // 1. Read any cached session on mount.
    (async () => {
      try {
        const { data } = await supabase.auth.getSession();
        const initialSession = data?.session ?? null;
        if (cancelled) return;
        sessionRef.current = initialSession;
        setSession(initialSession);
        armExpiryWarning(initialSession);

        if (initialSession?.user?.id) {
          loadProfile(initialSession.user.id);
        }
      } catch (err) {
        console.error('Could not restore the session:', err);
      } finally {
        if (!cancelled) {
          restored = true;
          if (!pending) setLoading(false);
        }
      }
    })();

    // 2. Listen for subsequent auth changes (sign-in / sign-out / token refresh).
    const { data: listener } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (cancelled) return;

      if (newSession?.user?.id) {
        // A late event for the session that is being signed out.
        if (newSession.user.id === signOutRef.current.userId) return;
        sessionRef.current = newSession;
        setSession(newSession);
        armExpiryWarning(newSession);
        // A fresh sign-in (or the silent refresh case) means we're authenticated
        // again — clear any stale "expired" flag from a previous session.
        setSessionExpired(false);
        // Not awaited: the SDK holds its auth lock while this callback runs,
        // and the query needs that lock.
        loadProfile(newSession.user.id);
      } else {
        // A deliberate sign-out has already cleared the session here. If there
        // still is one, the SDK lost it (expired refresh token, revoked
        // server-side, etc.).
        if (sessionRef.current) setSessionExpired(true);
        clearUser();
      }

      // TOKEN_REFRESHED fires silently; we don't surface anything to the user
      // beyond re-arming the warning timer (already done above).
      if (event === 'TOKEN_REFRESHED') {
        setSessionExpired(false);
      }
    });

    return () => {
      cancelled = true;
      retryProfileRef.current = null;
      clearUserRef.current = null;
      stopListeningElsewhere();
      clearExpiryTimer();
      listener?.subscription?.unsubscribe?.();
    };
  }, [armExpiryWarning, clearExpiryTimer]);

  const signIn = useCallback(async (email, password) => {
    // Let a sign-out on this device finish first, so it cannot hold up or end
    // the new session. Usually this is already done.
    await signOutRef.current.settled;
    signOutRef.current = { settled: null, userId: null };
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error };
  }, []);

  // Signs out on this device at once, also when offline. The server is told in
  // the background. Never throws, and a second call is harmless.
  const signOut = useCallback(async () => {
    const userId = sessionRef.current?.user?.id ?? signOutRef.current.userId;
    const current = { settled: endSession(), userId };
    signOutRef.current = current;
    clearUserRef.current?.();
    current.settled.then(() => {
      if (signOutRef.current === current) signOutRef.current = { settled: null, userId: null };
    });
  }, []);

  // Ask for the current user's profile again. Does nothing when signed out or
  // while a request is already pending.
  const retryProfile = useCallback(() => {
    retryProfileRef.current?.();
  }, []);

  // Allow consumers (e.g. the toast/redirect in ProtectedRoute) to clear the
  // flag after they've handled it, so it doesn't fire again on the next render.
  const acknowledgeSessionExpired = useCallback(() => {
    setSessionExpired(false);
  }, []);

  const acknowledgeSessionExpiringSoon = useCallback(() => {
    setSessionExpiringSoon(false);
  }, []);

  const user = session?.user ?? null;

  const value = useMemo(
    () => ({
      session,
      user,
      profile,
      profileStatus,
      loading,
      profileLoading,
      sessionExpired,
      sessionExpiringSoon,
      signIn,
      signOut,
      retryProfile,
      acknowledgeSessionExpired,
      acknowledgeSessionExpiringSoon,
    }),
    [
      session,
      user,
      profile,
      profileStatus,
      loading,
      profileLoading,
      sessionExpired,
      sessionExpiringSoon,
      signIn,
      signOut,
      retryProfile,
      acknowledgeSessionExpired,
      acknowledgeSessionExpiringSoon,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
