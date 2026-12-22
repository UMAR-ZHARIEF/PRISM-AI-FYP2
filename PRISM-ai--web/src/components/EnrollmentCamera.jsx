import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { aiUrl } from '../lib/api';
import './EnrollmentCamera.css';

// Frame space the server detects faces in: every frame is drawn onto a
// 640x480 canvas before upload, so bbox coordinates come back in this
// space and the overlay box scales from it to the displayed size.
const FRAME_W = 640;
const FRAME_H = 480;
const PREVIEW_INTERVAL_MS = 700;
const JPEG_QUALITY = 0.8;

// Guidance copy for each server verdict (short, friendly, no jargon).
const VERDICT_GUIDANCE = {
  no_face: { text: 'No face detected - move closer', tone: 'warn' },
  multiple: { text: 'Only one person in frame please', tone: 'warn' },
  low_confidence: { text: 'Hold still, lighting too low', tone: 'warn' },
  ok: { text: 'Good - hold still', tone: 'ok' },
};

// Guided poses, in capture order (mirrors the helper's POSE_ORDER), with
// the exact prompt words shown for each.
const POSE_SEQUENCE = ['front', 'left', 'right', 'up', 'down'];
const POSE_PROMPTS = {
  front: 'Look straight at the camera',
  left: 'Turn your head to your left',
  right: 'Turn your head to your right',
  up: 'Look slightly up',
  down: 'Look slightly down',
};
// Captures are fired by the component itself when the asked pose holds;
// this gap keeps a pause between banked poses (the helper's own dedupe is
// 0.5s, so 1.2s always clears it).
const AUTO_CAPTURE_GAP_MS = 1200;

// Copy for the camera-start failure, keyed by the getUserMedia error name
// (NotAllowedError, NotFoundError, ...) so the operator reads the true
// reason instead of a generic blocked message.
const CAMERA_ERROR_COPY = {
  NotAllowedError: {
    title: 'Camera blocked by the browser.',
    body: 'Allow the camera from the icon at the left of the address bar, then click Close and start again.',
  },
  SecurityError: {
    title: 'Camera blocked by the browser.',
    body: 'Allow the camera from the icon at the left of the address bar, then click Close and start again.',
  },
  NotFoundError: {
    title: 'No camera found.',
    body: 'Plug a webcam into this device, or use the button Enroll from classroom camera. Then click Close and start again.',
  },
  OverconstrainedError: {
    title: 'No camera found.',
    body: 'Plug a webcam into this device, or use the button Enroll from classroom camera. Then click Close and start again.',
  },
  NotReadableError: {
    title: 'The camera is used by another app.',
    body: 'Close the other app (video call, camera app), then click Close and start again.',
  },
  TrackStartError: {
    title: 'The camera is used by another app.',
    body: 'Close the other app (video call, camera app), then click Close and start again.',
  },
};

// Fallback for any other error name: the raw name goes in brackets so an
// unexpected browser error is still visible.
const cameraErrorCopyFor = (name) => {
  const hit = name && CAMERA_ERROR_COPY[name];
  if (hit) return hit;
  return {
    title: 'The camera could not be started.',
    body: `The browser reported [${name || 'UnknownError'}]. Then click Close and start again.`,
  };
};

// Small inline head cue for the asked pose: a plain head with a curved
// arrow showing the movement. 'left' is the PUPIL'S own left, which is the
// viewer's right in the mirrored preview, so that arrow bends rightward;
// 'right' bends leftward; 'up' and 'down' bend vertically; 'front' shows
// no arrow. Pure SVG, no image file.
function PoseCue({ pose }) {
  const arrow = {
    left: (
      <g>
        <path d="M24 9 A 17 17 0 0 1 41 26" />
        <path d="M37 24 L45 24 L41 32 Z" className="enrollcam-cue-arrowhead" />
      </g>
    ),
    right: (
      <g>
        <path d="M24 9 A 17 17 0 0 0 7 26" />
        <path d="M3 24 L11 24 L7 32 Z" className="enrollcam-cue-arrowhead" />
      </g>
    ),
    up: (
      <g>
        <path d="M40 34 Q 45 24 40 14" />
        <path d="M36 16 L44 16 L40 8 Z" className="enrollcam-cue-arrowhead" />
      </g>
    ),
    down: (
      <g>
        <path d="M40 14 Q 45 24 40 34" />
        <path d="M36 32 L44 32 L40 40 Z" className="enrollcam-cue-arrowhead" />
      </g>
    ),
  }[pose];
  if (!arrow) return null;
  return (
    <svg className="enrollcam-cue" viewBox="0 0 48 48" width="44" height="44" aria-hidden="true">
      <circle className="enrollcam-cue-head" cx="24" cy="27" r="12" />
      <circle className="enrollcam-cue-eye" cx="20" cy="24" r="1.4" />
      <circle className="enrollcam-cue-eye" cx="28" cy="24" r="1.4" />
      {arrow}
    </svg>
  );
}

/**
 * In-browser face enrollment camera (admin panel).
 *
 * Owns one enrollment session created by AdminPanel via
 * POST /api/ai/enroll/session. Runs a 700ms preview loop against
 * POST /api/ai/enroll/frame, walks the pupil through five guided poses
 * (the helper names the next pose; a capture frame fires by itself when
 * the asked pose holds), then auto-completes via
 * POST /api/ai/enroll/complete and hands the server's message to
 * onSuccess. Cancel (or leaving the page) DELETEs the session.
 */
export default function EnrollmentCamera({
  sessionId,
  studentName,
  requiredCaptures,
  onSuccess,
  onCancel,
}) {
  const { session } = useAuth();

  // starting -> live -> completing -> (unmount on success)
  // Any step can fall into 'camera-error' (no camera) or 'ended'
  // (server session gone / complete failed); both show a message
  // and a Close button that hands control back to AdminPanel.
  const [phase, setPhase] = useState('starting');
  const [guidance, setGuidance] = useState({ text: 'Looking for a face...', tone: 'warn' });
  const [verdict, setVerdict] = useState(null);
  const [bbox, setBbox] = useState(null); // {left,top,width,height} in % of the stage
  const [captures, setCaptures] = useState(0);
  const [required, setRequired] = useState(requiredCaptures || 5);
  const [flash, setFlash] = useState(false);
  // Guided pose state from the helper's frame answer: the pose asked next
  // (null once all five are banked), the correction line under the prompt,
  // and the already-banked poses for the dot row.
  const [nextPose, setNextPose] = useState('front');
  const [poseHint, setPoseHint] = useState('');
  const [banked, setBanked] = useState([]);
  // The getUserMedia error name of the failed camera start; the error copy
  // shown in the camera-error phase is chosen by it. Empty until it fails.
  const [cameraErrorName, setCameraErrorName] = useState('');
  const [endMessage, setEndMessage] = useState({
    title: 'Session ended - start again.',
    body: 'Click Close, then press Start Enrollment to try again.',
  });

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const canvasRef = useRef(null);
  const inFlightRef = useRef(false);
  // true once the session is consumed (completed or cancelled) so the
  // unmount cleanup knows not to send a DELETE for it.
  const finishedRef = useRef(false);
  const flashTimerRef = useRef(null);
  // Holds the short success pause (see finishEnrollment) so an unmount can
  // cancel the pending handoff to AdminPanel.
  const successTimerRef = useRef(null);
  // Auto-capture gate mirror for the preview interval (state updates are
  // not visible there between renders): the latest verdict/pose flags plus
  // when the last banked capture landed, so captures stay at least
  // AUTO_CAPTURE_GAP_MS apart.
  const autoGateRef = useRef({ verdictOk: false, poseOk: false, lastBankedAt: 0, lastCaptures: 0 });
  // The preview interval and the unmount cleanup run outside the render
  // loop, so they reach the latest values through this ref.
  const latestRef = useRef({});
  // True while the component is mounted; lets the deferred unmount
  // DELETE tell a real unmount apart from StrictMode's dev remount.
  const mountedRef = useRef(false);

  const authHeaders = () => {
    const token = session?.access_token;
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  const parseErrorMessage = async (res) => {
    try {
      const body = await res.json();
      return body?.message || body?.error || `Request failed (${res.status}).`;
    } catch {
      return `Request failed (${res.status}).`;
    }
  };

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  const finishEnrollment = async () => {
    if (finishedRef.current) return;
    finishedRef.current = true; // session is being consumed; skip the unmount DELETE
    setPhase('completing');
    setGuidance({ text: 'All captures done - saving...', tone: 'ok' });
    stopCamera();
    try {
      const res = await fetch(aiUrl('/api/ai/enroll/complete'), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ session_id: sessionId }),
      });
      if (!res.ok) {
        // e.g. 409 not enough captures: the session may still exist
        // server-side, so let the unmount cleanup DELETE it.
        finishedRef.current = false;
        setEndMessage({
          title: await parseErrorMessage(res),
          body: 'Click Close, then start enrollment again.',
        });
        setPhase('ended');
        return;
      }
      const body = await res.json().catch(() => ({}));
      const message = body.message || `Enrolled ${studentName}.`;
      // The recognition child reloads its faces file after a successful
      // enrollment. Keep the card on screen for a moment so the operator
      // reads that note in the guidance line, then hand back to AdminPanel.
      setGuidance({
        text: body.camera_reloading
          ? `${message} The camera is reloading its faces (about 30 seconds).`
          : message,
        tone: 'ok',
      });
      if (body.camera_reloading) {
        successTimerRef.current = setTimeout(() => onSuccess?.(message), 3000);
      } else {
        onSuccess?.(message);
      }
    } catch (err) {
      console.warn('EnrollmentCamera: complete failed', err);
      finishedRef.current = false;
      setEndMessage({
        title: 'Could not reach the server. Is the API running?',
        body: 'Click Close, then start enrollment again.',
      });
      setPhase('ended');
    }
  };

  const applyFrameResult = (body) => {
    const v = body.verdict || 'no_face';
    setVerdict(v);
    const g = VERDICT_GUIDANCE[v];
    if (g) setGuidance(g);
    if (Array.isArray(body.bbox) && body.bbox.length === 4) {
      const [x, y, w, h] = body.bbox;
      setBbox({
        left: `${(x / FRAME_W) * 100}%`,
        top: `${(y / FRAME_H) * 100}%`,
        width: `${(w / FRAME_W) * 100}%`,
        height: `${(h / FRAME_H) * 100}%`,
      });
    } else {
      setBbox(null);
    }
    if (typeof body.captures === 'number') setCaptures(body.captures);
    if (typeof body.required === 'number' && body.required > 0) setRequired(body.required);

    // Guided pose answer: the pose asked next (null when done), the
    // correction line, and the poses already banked.
    if (body.next_pose !== undefined) setNextPose(body.next_pose || null);
    setPoseHint(typeof body.pose_hint === 'string' ? body.pose_hint : '');
    if (Array.isArray(body.banked)) setBanked(body.banked);

    // Auto-capture gate mirror (read by the preview interval): a capture
    // banked whenever the helper's count grew.
    const gate = autoGateRef.current;
    const newCaptures = typeof body.captures === 'number' ? body.captures : gate.lastCaptures;
    const bankedNow = newCaptures > gate.lastCaptures;
    if (bankedNow) gate.lastBankedAt = Date.now();
    gate.lastCaptures = newCaptures;
    gate.poseOk = body.pose_ok === true;
    gate.verdictOk = v === 'ok';

    if (bankedNow) {
      // Brief green flash on the box: this capture was banked.
      setFlash(true);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashTimerRef.current = setTimeout(() => setFlash(false), 450);
    }

    const cap = typeof body.captures === 'number' ? body.captures : captures;
    const req = typeof body.required === 'number' && body.required > 0 ? body.required : required;
    if (body.done || cap >= req) finishEnrollment();
  };

  // One shared request path for preview ticks and automatic captures.
  const sendFrame = async (mode) => {
    if (inFlightRef.current || finishedRef.current) return;
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth) return;
    inFlightRef.current = true;
    try {
      if (!canvasRef.current) {
        const c = document.createElement('canvas');
        c.width = FRAME_W;
        c.height = FRAME_H;
        canvasRef.current = c;
      }
      const ctx = canvasRef.current.getContext('2d');
      ctx.drawImage(video, 0, 0, FRAME_W, FRAME_H);
      const image = canvasRef.current.toDataURL('image/jpeg', JPEG_QUALITY);
      const res = await fetch(aiUrl('/api/ai/enroll/frame'), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ session_id: sessionId, image, mode }),
      });
      if (res.status === 404 || res.status === 410) {
        // Session expired or the helper stopped: stop everything and
        // send the operator back to the Start button.
        finishedRef.current = true;
        stopCamera();
        setEndMessage({
          title: 'Session ended - start again.',
          body: 'Click Close, then press Start Enrollment to try again.',
        });
        setPhase('ended');
        return;
      }
      if (!res.ok) {
        setGuidance({ text: await parseErrorMessage(res), tone: 'error' });
        return;
      }
      const body = await res.json().catch(() => ({}));
      applyFrameResult(body);
    } catch (err) {
      console.warn('EnrollmentCamera: frame post failed', err);
      setGuidance({ text: 'Could not reach the server. Is the API running?', tone: 'error' });
    } finally {
      inFlightRef.current = false;
    }
  };

  // Keep the always-on listeners supplied with fresh values without
  // re-running their effects.
  useEffect(() => {
    latestRef.current = { sessionId, token: session?.access_token, sendFrame };
    mountedRef.current = true;
  });

  // Open the camera once on mount; stop its tracks when we go away.
  useEffect(() => {
    let cancelled = false;
    const start = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('camera unsupported');
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: FRAME_W, height: FRAME_H },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          video.play().catch(() => {});
        }
        setPhase('live');
      } catch (err) {
        console.warn('EnrollmentCamera: camera unavailable', err);
        if (!cancelled) {
          // Keep the true reason: the camera-error copy is chosen by name.
          setCameraErrorName(err?.name || 'UnknownError');
          setPhase('camera-error');
        }
      }
    };
    start();
    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  // Preview loop: only while live.
  useEffect(() => {
    if (phase !== 'live') return undefined;
    const id = setInterval(() => {
      // Guided capture: when the helper reports the asked pose held on a
      // clear single face and 1.2s passed since the previous banked
      // capture, fire ONE capture frame ourselves (no button); otherwise
      // keep previewing.
      const gate = autoGateRef.current;
      if (gate.poseOk && gate.verdictOk
          && Date.now() - gate.lastBankedAt >= AUTO_CAPTURE_GAP_MS) {
        latestRef.current.sendFrame?.('capture');
      } else {
        latestRef.current.sendFrame?.('preview');
      }
    }, PREVIEW_INTERVAL_MS);
    return () => clearInterval(id);
  }, [phase]);

  // Unmount cleanup: stop the camera and, if the session was never
  // completed or cancelled, fire-and-forget a DELETE so the server
  // does not keep a half-finished enrollment alive. StrictMode's dev
  // double-mount runs this cleanup once and remounts, so the DELETE
  // is deferred one tick and skipped when we come back.
  useEffect(() => () => {
    mountedRef.current = false;
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    if (successTimerRef.current) clearTimeout(successTimerRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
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

  // Close and cancel share one path: stop the camera, tell the server the
  // session is over when one was created (fire and forget, errors ignored),
  // then hand control back. No session id yet (the error came before the
  // POST answered): skip the DELETE, there is nothing to end.
  const endSessionThen = (callback) => {
    finishedRef.current = true; // consumed here, so no DELETE on unmount
    stopCamera();
    if (sessionId) {
      fetch(aiUrl('/api/ai/enroll/session'), {
        method: 'DELETE',
        headers: authHeaders(),
        body: JSON.stringify({ session_id: sessionId }),
      }).catch(() => {});
    }
    callback?.();
  };

  const handleCancel = () => endSessionThen(onCancel);

  const cameraErrorCopy = cameraErrorCopyFor(cameraErrorName);

  const showStage = phase === 'starting' || phase === 'live' || phase === 'completing';

  return (
    <div className="enrollcam">
      <div className="enrollcam-head">
        <div>
          <span className="eyebrow">Enrolling</span>
          <h3 className="enrollcam-name">{studentName}</h3>
        </div>
        <span
          className="enrollcam-count mono tnum"
          aria-label={`${captures} of ${required} captures`}
        >
          <strong>{captures}</strong> / {required}
        </span>
      </div>

      {showStage && (
        <div className="enrollcam-stage">
          <video ref={videoRef} className="enrollcam-video" autoPlay playsInline muted />
          {bbox && (
            <div
              className={`enrollcam-box${verdict === 'ok' ? ' is-ok' : ''}${flash ? ' is-flash' : ''}`}
              style={bbox}
            />
          )}
          {phase === 'starting' && <div className="enrollcam-veil">Starting the camera...</div>}
        </div>
      )}

      {(phase === 'live' || phase === 'completing') && (
        <p className={`enrollcam-guidance tone-${guidance.tone}`}>{guidance.text}</p>
      )}

      {phase === 'live' && nextPose && POSE_PROMPTS[nextPose] && (
        <div className="enrollcam-pose">
          <PoseCue pose={nextPose} />
          <div className="enrollcam-pose-copy">
            <p className="enrollcam-pose-prompt">{POSE_PROMPTS[nextPose]}</p>
            {poseHint ? <p className="enrollcam-pose-hint">{poseHint}</p> : null}
          </div>
        </div>
      )}

      {phase === 'live' && (
        <div className="enrollcam-actions">
          <div
            className="enrollcam-dots"
            aria-label={`${captures} of ${required} poses captured`}
          >
            {POSE_SEQUENCE.map((pose) => (
              <span
                key={pose}
                className={`enrollcam-dot${banked.includes(pose) ? ' is-done' : ''}`}
                title={POSE_PROMPTS[pose]}
              />
            ))}
            <span className="enrollcam-dot-count mono tnum">{captures} / {required}</span>
          </div>
          <button className="btn btn-outline" onClick={handleCancel}>
            <X size={16} /> Cancel
          </button>
        </div>
      )}

      {phase === 'camera-error' && (
        <div className="enrollcam-ended">
          <p className="enrollcam-ended-title">{cameraErrorCopy.title}</p>
          <p className="enrollcam-ended-body">{cameraErrorCopy.body}</p>
          <button className="btn btn-outline" onClick={() => endSessionThen(onCancel)}>
            <X size={16} /> Close
          </button>
        </div>
      )}

      {phase === 'ended' && (
        <div className="enrollcam-ended">
          <p className="enrollcam-ended-title">{endMessage.title}</p>
          <p className="enrollcam-ended-body">{endMessage.body}</p>
          <button className="btn btn-outline" onClick={() => endSessionThen(onCancel)}>
            <X size={16} /> Close
          </button>
        </div>
      )}
    </div>
  );
}
