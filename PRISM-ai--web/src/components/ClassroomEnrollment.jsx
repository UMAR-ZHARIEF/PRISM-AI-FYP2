import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { aiUrl } from '../lib/api';
import LiveStream from './LiveStream';
import './ClassroomEnrollment.css';

// Polling cadence matches the capture loop on the server (0.7 s): the
// progress answer is refreshed each tick. The live picture needs no
// polling: it streams into the canvas through its own short-lived ticket URL.
const POLL_INTERVAL_MS = 700;
const SAVED_HOLD_MS = 2000;
// Stream retry behaviour, read from the Camera page's stream handling: a
// stream error remounts the stream with a fresh ticket after the same pause,
// at most the same number of times; then the waiting sentence stays (the
// enrolment itself keeps running through the progress poll).
const STREAM_RETRY_DELAY_MS = 5000;
const STREAM_MAX_RETRIES = 3;

// Status line copy for each helper verdict (exact words from the brief).
const VERDICT_TEXT = {
  no_face: 'No face in the picture',
  multiple: 'More than one face: only the pupil in front of the camera',
  low_confidence: 'Hold still, look at the camera',
  ok: 'Good',
};

// Pose prompt wording, exactly what the capture helper speaks.
const POSE_TEXT = {
  front: 'Look straight at the camera',
  left: 'Turn your head to your left',
  right: 'Turn your head to your right',
  up: 'Look slightly up',
  down: 'Look slightly down',
};

/**
 * Classroom-camera face enrollment (admin panel).
 *
 * Drives one enrollment session that reads the recognition camera instead
 * of the admin's browser camera: the server paused the camera program,
 * spawned the Python capture helper and handed us the session id. This
 * component only watches the progress GET (the live picture streams into
 * the canvas through its own ticket URL, GET /api/ai/enroll/ticket), calls
 * POST /api/ai/enroll/complete once the capture reports done, and Cancel
 * (or leaving the page) DELETEs the session so the camera comes back.
 */
export default function ClassroomEnrollment({
  sessionId,
  studentName,
  requiredCaptures,
  cameraLabel,
  onCancel,
  onSuccess,
}) {
  const { session } = useAuth();

  // live -> saving -> saved (unmounts after the 2 s hold)
  // Any step can fall into 'error' (capture failed) or 'ended' (the server
  // no longer knows the session); both show a Close button that hands
  // control back to AdminPanel like the browser-enrollment component does.
  const [phase, setPhase] = useState('live');
  const [progress, setProgress] = useState(null);
  const [errorText, setErrorText] = useState('');
  const [saved, setSaved] = useState(null); // { reloading, message }
  // The live picture: a short-lived ticket URL (GET /api/ai/enroll/ticket)
  // goes straight into LiveStream's src, the same way the Camera page mounts
  // its stream. streamLoaded flips once LiveStream has really drawn a
  // picture (onLive); until then the stage shows the waiting sentence.
  const [streamUrl, setStreamUrl] = useState(null);
  const [streamLoaded, setStreamLoaded] = useState(false);
  const [streamEpoch, setStreamEpoch] = useState(0); // remounts the stream per retry

  const stoppedRef = useRef(false);
  const completingRef = useRef(false); // complete POST in flight or done once
  // true once the session is consumed (completed or deliberately closed) so
  // the unmount cleanup knows not to send a DELETE for it.
  const finishedRef = useRef(false);
  const streamAttemptRef = useRef(0);
  const streamEpochRef = useRef(0);
  const streamRetryTimerRef = useRef(null);
  const savedTimerRef = useRef(null);
  // The poll interval and the unmount cleanup run outside the render loop,
  // so they reach the latest values through this ref.
  const latestRef = useRef({});
  // True while the component is mounted; lets the deferred unmount DELETE
  // tell a real unmount apart from StrictMode's dev remount.
  const mountedRef = useRef(false);

  // One complete call, exactly once, when the capture reports done.
  const finishEnrollment = async () => {
    setPhase('saving');
    const { sessionId: id, token } = latestRef.current;
    try {
      const res = await fetch(aiUrl('/api/ai/enroll/complete'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ session_id: id }),
      });
      if (!res.ok) {
        // The session may still exist server-side, so let the unmount
        // cleanup DELETE it if the operator just closes the page.
        const body = await res.json().catch(() => ({}));
        setErrorText(body?.message || body?.error || `Request failed (${res.status}).`);
        setPhase('error');
        return;
      }
      const body = await res.json().catch(() => ({}));
      finishedRef.current = true; // consumed: no DELETE on unmount
      const message = body.message || `Enrolled ${studentName}.`;
      setSaved({
        reloading: body.camera_reloading === true,
        restarting: body.camera_restarting === true,
        message,
      });
      setPhase('saved');
      savedTimerRef.current = setTimeout(() => onSuccess?.(message), SAVED_HOLD_MS);
    } catch (err) {
      console.warn('ClassroomEnrollment: complete failed', err);
      setErrorText('Could not reach the server. Is the API running?');
      setPhase('error');
    }
  };

  // One poll tick: the progress answer first (it can end the loop). The
  // picture itself needs no polling: it streams through its ticket URL.
  const pollOnce = async () => {
    const { sessionId: id, token } = latestRef.current;
    if (!id) return;
    try {
      const res = await fetch(aiUrl(`/api/ai/enroll/progress?session_id=${encodeURIComponent(id)}`), {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (stoppedRef.current) return;
      if (res.status === 404 || res.status === 410) {
        setPhase('ended'); // the server dropped the session (stale, helper gone)
        return;
      }
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (stoppedRef.current) return;
        setProgress(body);
        if (body.error) {
          setErrorText(body.error);
          setPhase('error');
          return;
        }
        if (body.done && !completingRef.current) {
          completingRef.current = true;
          finishEnrollment();
          return;
        }
      }
    } catch (err) {
      console.warn('ClassroomEnrollment: progress poll failed', err);
    }
  };

  // Keep the interval and the unmount cleanup supplied with fresh values
  // without re-running their effects (same pattern as EnrollmentCamera).
  useEffect(() => {
    latestRef.current = { sessionId, token: session?.access_token, pollOnce };
    mountedRef.current = true;
  });

  // Poll loop: only while live; the phase transitions stop it by re-running
  // this effect with a phase that returns early.
  useEffect(() => {
    if (phase !== 'live') return undefined;
    stoppedRef.current = false;
    const id = setInterval(() => {
      latestRef.current.pollOnce?.();
    }, POLL_INTERVAL_MS);
    latestRef.current.pollOnce?.();
    return () => {
      stoppedRef.current = true;
      clearInterval(id);
    };
  }, [phase]);

  // One ticket fetch per stream mount (and per retry): a fresh short-lived URL
  // for the stream, the same way the Camera page asks for its pass-key
  // before it mounts the picture.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { sessionId: id, token } = latestRef.current;
      if (!id) return;
      try {
        const res = await fetch(aiUrl(`/api/ai/enroll/ticket?session_id=${encodeURIComponent(id)}`), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(4000),
        });
        const body = await res.json().catch(() => ({}));
        if (cancelled) return;
        setStreamUrl(res.ok && typeof body?.url === 'string' ? body.url : null);
      } catch {
        if (!cancelled) setStreamUrl(null);
      }
    })();
    return () => { cancelled = true; };
  }, [streamEpoch, sessionId]);

  const handleStreamLoad = () => {
    // LiveStream has really drawn a picture: drop the waiting sentence.
    setStreamLoaded(true);
  };
  // Retry-on-error, read from the Camera page's stream handling: a stream
  // error remounts the stream with a fresh ticket after the same pause, at
  // most STREAM_MAX_RETRIES times; then the waiting sentence stays.
  const handleStreamError = () => {
    setStreamLoaded(false);
    if (streamAttemptRef.current >= STREAM_MAX_RETRIES) {
      setStreamUrl(null);
      return;
    }
    streamAttemptRef.current += 1;
    streamRetryTimerRef.current = setTimeout(() => {
      streamRetryTimerRef.current = null;
      streamEpochRef.current += 1;
      setStreamEpoch(streamEpochRef.current);
    }, STREAM_RETRY_DELAY_MS);
  };

  // Unmount cleanup: the aborted stream fetch releases its socket, and if
  // the session was never completed or deliberately closed, fire-and-forget
  // a DELETE so the
  // server ends the session and brings the camera back. StrictMode's dev
  // double-mount runs this cleanup once and remounts, so the DELETE is
  // deferred one tick and skipped when we come back.
  useEffect(() => () => {
    mountedRef.current = false;
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    if (streamRetryTimerRef.current) clearTimeout(streamRetryTimerRef.current);
    setTimeout(() => {
      if (mountedRef.current) return; // remounted (StrictMode dev): session stays live
      const { sessionId: id, token } = latestRef.current;
      if (!finishedRef.current && id) {
        fetch(aiUrl('/api/ai/enroll/session'), {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ session_id: id }),
          keepalive: true,
        }).catch(() => {});
      }
    }, 0);
  }, []);

  // Cancel and Close share one exit path: DELETE the session (a session the
  // server already dropped answers 404 harmlessly), then hand back.
  const handleExit = () => {
    finishedRef.current = true;
    const { sessionId: id, token } = latestRef.current;
    if (id) {
      fetch(aiUrl('/api/ai/enroll/session'), {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ session_id: id }),
      }).catch(() => {});
    }
    onCancel?.();
  };

  const captures = typeof progress?.captures === 'number' ? progress.captures : 0;
  const required = typeof progress?.required === 'number' && progress.required > 0
    ? progress.required
    : (requiredCaptures || 5);
  const verdictText = progress?.verdict
    ? (VERDICT_TEXT[progress.verdict] || 'Watching the classroom camera...')
    : 'Starting the classroom camera...';
  // The helper's pose_hint replaces the standard prompt when it sends one;
  // otherwise the prompt for next_pose is shown.
  const poseText = (typeof progress?.pose_hint === 'string' && progress.pose_hint)
    || POSE_TEXT[progress?.next_pose] || '';
  const tone = progress?.verdict === 'ok' ? 'ok' : 'warn';
  const saving = phase === 'saving';

  return (
    <div className="enrollclass">
      <div className="enrollclass-head">
        <div>
          <span className="eyebrow">Enrolling</span>
          <h3 className="enrollclass-name">{studentName}</h3>
          <p className="enrollclass-camera">Camera: {cameraLabel || 'classroom camera'}</p>
        </div>
        <span className="enrollclass-count mono tnum" aria-label={`${captures} of ${required} captures`}>
          <strong>{captures}</strong> / {required}
        </span>
      </div>

      <p className="enrollclass-note">
        The live camera is paused during the enrolment and comes back by itself.
      </p>

      <div className="enrollclass-stage">
        {streamUrl ? (
          <LiveStream
            key={streamEpoch}
            src={aiUrl(streamUrl)}
            alt="Live classroom camera preview"
            className="enrollclass-frame"
            onLive={handleStreamLoad}
            onError={handleStreamError}
          />
        ) : null}
        {!streamLoaded && (
          <div className={`enrollclass-veil${streamUrl ? ' is-covering' : ''}`}>
            Waiting for the first picture...
          </div>
        )}
        {saving && <div className="enrollclass-veil">Saving the enrolment...</div>}
      </div>

      {(phase === 'live' || saving) && (
        <>
          <p className={`enrollclass-guidance tone-${saving ? 'ok' : tone}`}>{verdictText}</p>
          {poseText && !saving && <p className="enrollclass-pose">{poseText}</p>}
          <div className="enrollclass-dots" aria-hidden="true">
            {[0, 1, 2, 3, 4].map((i) => (
              <span key={i} className={`enrollclass-dot${i < Math.min(captures, 5) ? ' is-filled' : ''}`} />
            ))}
          </div>
        </>
      )}

      {(phase === 'live' || saving) && (
        <div className="enrollclass-actions">
          <button className="btn btn-outline" onClick={handleExit}>
            <X size={16} /> Cancel
          </button>
        </div>
      )}

      {phase === 'saved' && (
        <div className="enrollclass-ended">
          <p className="enrollclass-ended-title">Saved.</p>
          {saved?.reloading && (
            <p className="enrollclass-ended-body">The camera is reloading its faces (about 30 seconds).</p>
          )}
          {saved?.restarting && (
            <p className="enrollclass-ended-body">The live camera is starting again.</p>
          )}
        </div>
      )}

      {phase === 'error' && (
        <div className="enrollclass-ended is-error">
          <p className="enrollclass-ended-title">{errorText}</p>
          <button className="btn btn-outline" onClick={handleExit}>
            <X size={16} /> Close
          </button>
        </div>
      )}

      {phase === 'ended' && (
        <div className="enrollclass-ended">
          <p className="enrollclass-ended-title">Session ended - start again.</p>
          <p className="enrollclass-ended-body">Click Close, then start enrollment again.</p>
          <button className="btn btn-outline" onClick={handleExit}>
            <X size={16} /> Close
          </button>
        </div>
      )}
    </div>
  );
}
