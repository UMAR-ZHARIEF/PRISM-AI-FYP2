import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { RefreshCw, Video, VideoOff, AlertTriangle, Play, Square, Loader2 } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { aiUrl, STREAM_URL } from '../lib/api';
import './Camera.css';
import { cameraStreamReducer, initialStreamState, STREAM_STARTUP_TIMEOUT_MS, STREAM_RETRY_DELAY_MS } from './cameraStreamState';
import { buildCameraPickerOptions, isDevicePick, pickToSavedValue, pickedDeviceId, CURRENT_CAMERA_VALUE, BROWSER_CAMERA_VALUE } from './cameraPickerOptions';
import { cameraErrorText } from './browserCameraErrors';
import DeviceCamera from '../components/DeviceCamera';
import LiveStream from '../components/LiveStream';

// Live Camera page: Express (port 3001) supervises the Python face-recognition
// process. Python owns the webcam exclusively and serves an MJPEG stream on
// port 5174; Vite proxies /stream → :5174 and the LiveStream component draws
// the annotated feed itself onto a canvas (the browser's <img> delayed the
// stream by about half a second and leaked one stream socket per mount).
// Browser-side getUserMedia runs only when the picked camera is one of this
// device's own cameras (a device:<index> pick or the 'browser' option):
// DeviceCamera below opens the picked device, posts the pictures to Express,
// and Python consumes that feed like any other stream address.

// After a Start click the page polls /api/ai/process every 500 ms for up to
// 15 s (opening the camera takes seconds), then falls back to the normal
// 5 s poll.
const STARTUP_FAST_POLL_MS = 500;
const STARTUP_FAST_POLL_WINDOW_MS = 15000;
export default function Camera() {
  // AI bridge state — mirrors Dashboard.jsx's /api/health poller.
  const [ai, setAi] = useState({ status: 'offline', tracked: 0, lastUpdate: null });
  // Detected students pushed by the Python AI to /api/attendance.
  const [detections, setDetections] = useState([]);

  // Process-management state for the Python child that Express supervises.
  // `running` = Express has a live child PID; distinct from `ai.status`
  // which only flips to 'online' once Python actually POSTs detections.
  const [proc, setProc] = useState({ available: null, running: false, streamReady: false, standby: false, cameraRetrying: false, pid: null, startedAt: null, lastError: null });
  const [procBusy, setProcBusy] = useState(false); // true during start/stop in-flight
  const [procError, setProcError] = useState('');
  // Timestamp of the most recent Start click (0 = none): it drives the 500 ms
  // status poll and the "Opening the camera..." sentence for 15 s.
  const [startupDeadline, setStartupDeadline] = useState(0);

  const [stream, dispatchStream] = useReducer(cameraStreamReducer, initialStreamState);
  const procRequestRef = useRef(0);
  // Imperative handle of the DeviceCamera component (this device's camera,
  // mounted in the preview frame only while the picked camera is 'browser'):
  // start() opens the camera and begins the frame posts, stop() ends them and
  // frees the camera.
  const deviceCamRef = useRef(null);
  const processKey = proc.running ? `${proc.pid}:${proc.startedAt || 'running'}` : null;
  const currentStream = stream.sessionKey === processKey ? stream : { ...initialStreamState, sessionKey: processKey };
  const streamState = !proc.running ? 'idle' : currentStream.phase;

  const { session } = useAuth();

  // Address of the live picture: the stream address plus a short-lived pass-key
  // (GET /api/camera-ticket). Without a key (no secret configured, local
  // development) the plain stream address is used.
  const [streamSrc, setStreamSrc] = useState(null);
  // The live picture's real shape as "<w> / <h>", reported by LiveStream from
  // the canvas's width/height attributes on its first drawn frame (the camera
  // may answer 1280x720, 640x480 or any other size; STREAM_MAX_WIDTH caps
  // only the width). While the stream phase is live the page sets it on the
  // frame as the --live-cam-ratio CSS variable, so the frame takes the
  // picture's own shape and the contained picture shows no bars; idle,
  // connecting and error keep the 16/9 placeholder shape. Null = no picture
  // seen yet; a stale value is harmless because it is applied only while
  // live, and the next session's first frame re-reports before onLive.
  const [liveRatio, setLiveRatio] = useState(null);

  // --- Camera picker (the camera is chosen on this page, not in a file) -----
  // GET /api/camera: masked current value, the connected camera list, and
  // whether the signed-in actor may edit (teachers only; the page itself is
  // teacher-only). cameraPick holds the select's value: the camera really in
  // use (a listed camera's number as text, or 'current' when the back end
  // line holds anything else, such as a stream address), or 'custom' for the
  // typed stream address in cameraCustom.
  const [cameraInfo, setCameraInfo] = useState(null);
  const [cameraPick, setCameraPick] = useState('');
  // True only after the teacher changes the select herself: the page's own
  // auto-sync must not count as a touch, so the picker keeps following the
  // camera in use until she does.
  const cameraTouchedRef = useRef(false);
  const [cameraCustom, setCameraCustom] = useState('');
  const [cameraBusy, setCameraBusy] = useState(false);
  const [cameraMsg, setCameraMsg] = useState('');
  const [cameraErr, setCameraErr] = useState('');
  // The browser's video inputs in enumerateDevices order: each entry carries
  // only the opaque deviceId (a neutral numbered label is built from its
  // position, so no brand name can reach the screen). Before the browser's
  // camera permission is granted the list stays empty or holds one entry with
  // an empty deviceId, which is what makes the list button below appear.
  const [deviceCams, setDeviceCams] = useState([]);
  const [cameraListing, setCameraListing] = useState(false);
  // True when the picked camera is one of this device's own cameras: the
  // teacher picked a device:<index> option or the 'browser' option. DeviceCamera
  // is mounted in the preview frame only while this holds, and the Start
  // handler opens the picked device before the server start.
  const browserCamPicked = isDevicePick(cameraPick) || cameraPick === BROWSER_CAMERA_VALUE;

  // --- AI status + detections polling --------------------------------------
  // GET /api/health stays public, but /api/attendance and /api/ai/process are
  // staff-only now, so every poll carries the signed-in user's JWT.
  const authHeaders = useCallback(() => (
    session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}
  ), [session]);
  const invalidateProcRequest = useCallback(() => { ++procRequestRef.current; }, []);

  const fetchAi = useCallback(async () => {
    try {
      const r = await fetch(aiUrl('/api/health'), { headers: authHeaders() });
      const d = r.ok ? await r.json() : null;
      setAi({ status: d?.aiStatus || 'offline', tracked: d?.studentsTracked || 0, lastUpdate: d?.lastUpdate || null });
    } catch {
      setAi({ status: 'offline', tracked: 0, lastUpdate: null });
    }
  }, [authHeaders]);

  const fetchDetections = useCallback(async () => {
    try {
      const r = await fetch(aiUrl('/api/attendance'), { headers: authHeaders() });
      if (!r.ok) return;
      const d = await r.json();
      const list = Array.isArray(d?.attendanceToday) ? d.attendanceToday : [];
      setDetections(list);
    } catch {
      // Express bridge offline — keep prior list, just don't update.
    }
  }, [authHeaders]);

  // Poll the supervised child process status alongside health/detections.
  const fetchProc = useCallback(async () => {
    const requestId = ++procRequestRef.current;
    try {
      const r = await fetch(aiUrl('/api/ai/process'), { headers: authHeaders(), signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error(`AI status unavailable (${r.status})`);
      const d = await r.json();
      if (requestId !== procRequestRef.current) return;
      setProc({ available: true, running: !!d.running, streamReady: d.running === true && d.streamReady === true, standby: d.standby === true, cameraRetrying: d.cameraRetrying === true, pid: d.pid ?? null, startedAt: d.startedAt ?? null, lastError: d.lastError ?? null });
    } catch {
      if (requestId !== procRequestRef.current) return;
      // Fail closed: never retain a stale running/ready snapshot after a
      // backend outage or auth failure, which would keep requesting /stream.
      setProc({ available: false, running: false, streamReady: false, standby: false, cameraRetrying: false, pid: null, startedAt: null, lastError: 'Cannot check the AI service. Check the backend connection and your sign-in session, then retry.' });
    }
  }, [authHeaders]);

  // Read the camera choice (current label + connected list + canEdit). The
  // back end caches the connected list for 10 s, so a 10 s poll stays cheap.
  const fetchCamera = useCallback(async () => {
    try {
      const r = await fetch(aiUrl('/api/camera'), { headers: authHeaders(), signal: AbortSignal.timeout(4000) });
      if (!r.ok) return;
      const d = await r.json();
      setCameraInfo({
        current: d?.current ?? 'Not set',
        index: typeof d?.index === 'number' ? d.index : null,
        connected: Array.isArray(d?.connected) ? d.connected : [],
        canEdit: d?.canEdit === true,
      });
    } catch {
      // Backend offline: keep whatever the page already shows.
    }
  }, [authHeaders]);

  // Enumerate the browser's video inputs (never opens a camera). Run on mount
  // and on 'devicechange' so a plugged-in webcam shows up without a reload.
  const refreshDeviceCams = useCallback(async () => {
    try {
      const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
      if (!md?.enumerateDevices) {
        setDeviceCams([]);
        return;
      }
      const list = await md.enumerateDevices();
      const vids = (Array.isArray(list) ? list : [])
        .filter((d) => d.kind === 'videoinput')
        .map((d) => ({ deviceId: d.deviceId || '' }));
      setDeviceCams(vids);
    } catch {
      setDeviceCams([]);
    }
  }, []);

  useEffect(() => {
    refreshDeviceCams();
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md?.addEventListener) return undefined;
    const onChange = () => { refreshDeviceCams(); };
    md.addEventListener('devicechange', onChange);
    return () => md.removeEventListener('devicechange', onChange);
  }, [refreshDeviceCams]);

  // Ask the browser's permission once so the full camera list appears: the
  // stream is stopped at once and no frame loop starts; the list is then
  // re-read with the real device ids.
  const listDeviceCameras = useCallback(async () => {
    setCameraErr('');
    setCameraListing(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraErr(cameraErrorText(new Error('camera unsupported')));
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      stream.getTracks().forEach((t) => t.stop());
      await refreshDeviceCams();
    } catch (e) {
      setCameraErr(cameraErrorText(e));
    } finally {
      setCameraListing(false);
    }
  }, [refreshDeviceCams]);

  useEffect(() => {
    fetchAi();
    fetchDetections();
    fetchProc();
    fetchCamera();
    const a = setInterval(fetchAi, 5000);
    const b = setInterval(fetchDetections, 5000);
    const c = setInterval(fetchProc, 5000);
    const d = setInterval(fetchCamera, 10000);
    return () => { clearInterval(a); clearInterval(b); clearInterval(c); clearInterval(d); invalidateProcRequest(); };
  }, [fetchAi, fetchDetections, fetchProc, fetchCamera, invalidateProcRequest]);

  // After a Start click: poll the process status every 500 ms until the
  // camera is running or 15 s passed, then fall back to the normal 5 s poll
  // (the camera open itself takes seconds; the page must not sit through
  // 5 s gaps while the user watches the box).
  useEffect(() => {
    if (!(startupDeadline > Date.now()) || proc.running) return undefined;
    const fast = setInterval(fetchProc, STARTUP_FAST_POLL_MS);
    const stop = setTimeout(() => setStartupDeadline(0), Math.max(0, startupDeadline - Date.now()));
    return () => { clearInterval(fast); clearTimeout(stop); };
  }, [startupDeadline, proc.running, fetchProc]);

  // Preselect the camera really in use, but only until the teacher changes
  // the select herself: the cameraTouchedRef guard keeps a manual selection
  // or a typed stream address across the 10 s polls (the page's own auto-sync
  // does not count as a touch, and a successful Save clears the touch so the
  // picker follows the saved camera again). buildCameraPickerOptions
  // chooses the listed laptop camera's number, one of this device's video
  // inputs, or the extra "Current camera" option when the line holds a
  // stream address, so the select's value always matches a real option. Before, a stream address left cameraPick at ''
  // and the browser fell back to showing the first listed camera as
  // selected while the card showed the stream address (defect of 00:35 on
  // 2026-12-22).
  useEffect(() => {
    if (!cameraInfo || cameraTouchedRef.current) return;
    setCameraPick(buildCameraPickerOptions(cameraInfo, deviceCams).selected);
  }, [cameraInfo, cameraPick, deviceCams]);

  // Page unmount is a Stop path for this device's camera: stop() runs through
  // the imperative handle captured while DeviceCamera is mounted, because
  // React detaches the child's ref before a parent's unmount cleanup runs.
  // The effect re-runs when the picker leaves 'browser' too: DeviceCamera
  // unmounts then, and its camera is freed with the same stop path.
  useEffect(() => {
    const handle = deviceCamRef.current;
    return () => { handle?.stop?.(); };
  }, [browserCamPicked]);

  useEffect(() => {
    dispatchStream({ type: 'reset', sessionKey: processKey });
  }, [processKey]);

  const waitingForStream = proc.running && streamState !== 'live' && streamState !== 'error';
  useEffect(() => {
    if (!waitingForStream) return undefined;
    const timer = setTimeout(() => dispatchStream({ type: 'timeout', sessionKey: processKey }), STREAM_STARTUP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [processKey, waitingForStream, currentStream.retryEpoch]);

  useEffect(() => {
    if (!proc.streamReady) dispatchStream({ type: 'disconnected', sessionKey: processKey });
  }, [processKey, proc.streamReady]);

  // The error box clears itself once the supervised child is running again:
  // an old refusal sentence must not sit under an "AI Online" pill (walk
  // 2026-12-21: the enrolment refusal stayed visible after the camera
  // program came back by itself).
  useEffect(() => {
    if (proc.running) setProcError('');
  }, [proc.running]);

  useEffect(() => {
    if (!proc.running || streamState !== 'retry') return undefined;
    const timer = setTimeout(async () => {
      await fetchProc();
      dispatchStream({ type: 'retry', sessionKey: processKey });
    }, STREAM_RETRY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [proc.running, processKey, streamState, fetchProc]);

  const handleStreamError = () => {
    dispatchStream({ type: 'failed', sessionKey: processKey });
    fetchProc();
  };
  const handleStreamLoad = () => dispatchStream({ type: 'loaded', sessionKey: processKey });
  // LiveStream reports the canvas's real size when it changes (first frame
  // always). The same string bails out of the state update, and LiveStream
  // calls this only on a size change, so live frames cause no extra renders.
  const handleStreamSize = useCallback((w, h) => {
    setLiveRatio(`${w} / ${h}`);
  }, []);
  const handleManualRetry = () => {
    dispatchStream({ type: 'manual', sessionKey: processKey });
    fetchProc();
  };

  // --- Start / Stop AI handlers --------------------------------------------
  // PUT /api/camera: save one camera value and refresh the card's read on
  // success. Returns { ok, body, error } so callers can show the same copy.
  const putCameraValue = useCallback(async (value) => {
    const token = session?.access_token;
    if (!token) {
      return { ok: false, body: null, error: 'You must be signed in as a teacher to change the camera.' };
    }
    try {
      const r = await fetch(aiUrl('/api/camera'), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ value }),
      });
      let body = null;
      try { body = await r.json(); } catch { /* non-JSON */ }
      if (r.ok && body?.current) {
        await fetchCamera();
        return { ok: true, body, error: '' };
      }
      return { ok: false, body, error: body?.error || `Request failed (${r.status})` };
    } catch (e) {
      return { ok: false, body: null, error: e?.message || 'Could not save the camera.' };
    }
  }, [session, fetchCamera]);

  const callAiAction = useCallback(async (action) => {
    setProcError('');
    const token = session?.access_token;
    if (!token) {
      setProcError('You must be signed in as an admin or teacher to control the AI service.');
      return;
    }
    setProcBusy(true);
    try {
      const r = await fetch(aiUrl(`/api/ai/${action}`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      if (!r.ok) {
        let msg = `Request failed (${r.status})`;
        try { const body = await r.json(); msg = body?.error || msg; } catch { /* non-JSON */ }
        setProcError(msg);
      }
      // Refresh both health + process state immediately — don't wait 5s.
      await Promise.allSettled([fetchProc(), fetchAi()]);
    } catch (e) {
      setProcError(e?.message || `Failed to ${action} AI service.`);
    } finally {
      setProcBusy(false);
    }
  }, [session, fetchProc, fetchAi]);

  const startAi = useCallback(async () => {
    setStartupDeadline(Date.now() + STARTUP_FAST_POLL_WINDOW_MS);
    setCameraErr('');
    // Pressing Start uses the picked camera without a Save camera click: the
    // pick is saved first, and only when the server's saved camera differs.
    // The touched guard is not cleared here, so a picked device stays picked
    // after the server's current camera changes.
    const savedValue = pickToSavedValue(cameraPick, cameraCustom);
    const alreadySaved = savedValue === null
      || (savedValue === BROWSER_CAMERA_VALUE && cameraInfo?.current === "This device's camera")
      || (/^\d+$/.test(savedValue) && cameraInfo?.index === Number(savedValue));
    if (!alreadySaved) {
      setCameraBusy(true);
      const saved = await putCameraValue(savedValue);
      setCameraBusy(false);
      if (!saved.ok) {
        setCameraErr(saved.error);
        setStartupDeadline(0);
        return;
      }
    }
    // When the picked camera is this device's own camera, it is opened in the
    // browser BEFORE the server start: its start() resolves on the first
    // accepted frame, so the recognition program finds its stream already
    // fed. A rejection puts the sentence in the same error box the server's
    // refusal uses, and the start call is not made.
    if (browserCamPicked) {
      setProcBusy(true);
      try {
        await deviceCamRef.current?.start(pickedDeviceId(deviceCams, cameraPick));
      } catch (e) {
        setStartupDeadline(0);
        setProcError(e?.message || "This device's camera could not be started.");
        setProcBusy(false);
        return;
      }
      // The browser's permission is granted now, so the full camera list
      // becomes visible.
      await refreshDeviceCams();
    }
    return callAiAction('start');
  }, [callAiAction, browserCamPicked, cameraPick, cameraCustom, cameraInfo, deviceCams, putCameraValue, refreshDeviceCams]);
  const stopAi = useCallback(() => {
    // A Stop during the 15 s opening window ends the opening state at once:
    // clearing the deadline stops the fast poll and the overlay sentence.
    setStartupDeadline(0);
    // Stop path: the device camera ends with the AI (its handle exists only
    // while a device camera is picked, so this is a no-op otherwise).
    deviceCamRef.current?.stop?.();
    return callAiAction('stop');
  }, [callAiAction]);

  // Save the camera choice (teachers only): PUT /api/camera carries the selected
  // camera number or the typed stream address. On success the server's masked
  // label is shown with the next step; on failure its error sentence is shown.
  const saveCamera = useCallback(async () => {
    setCameraMsg('');
    setCameraErr('');
    if (cameraPick === CURRENT_CAMERA_VALUE) {
      // The current camera's real value never reaches the browser (the back
      // end masks it), so there is nothing safe to send back: saving must
      // change nothing, and it says so instead of making a request.
      setCameraMsg('Camera unchanged: the current camera stays in use.');
      return;
    }
    const token = session?.access_token;
    if (!token) {
      setCameraErr('You must be signed in as a teacher to change the camera.');
      return;
    }
    setCameraBusy(true);
    try {
      const saved = await putCameraValue(pickToSavedValue(cameraPick, cameraCustom));
      if (saved.ok) {
        // Saved: the picker follows the saved camera again, so clear the
        // touch so fetchCamera's read re-syncs the select below.
        cameraTouchedRef.current = false;
        setCameraMsg(`Camera saved: ${saved.body.current}. Press Start AI.`);
      } else {
        setCameraErr(saved.error);
      }
    } finally {
      setCameraBusy(false);
    }
  }, [session, cameraPick, cameraCustom, putCameraValue]);

  // --- Helpers -------------------------------------------------------------
  const aiOnline = proc.available === true && proc.running && ai.status === 'online';
  // The pill's on truth (2026-12-29 fix): the live picture flows when the
  // supervised child runs and the back end's stream probe is ready, a weaker
  // bar than aiOnline (which also waits for Python's own POSTs), so the pill
  // says "AI Online" while the picture is on screen.
  const pillOn = aiOnline || (proc.running === true && proc.streamReady === true);
  // Right after a Start click the server reports the standby program with its
  // camera still closed: say "Opening the camera..." instead of the wrong
  // "AI service is not running" (walk 2026-12-21 review finding 3).
  const openingCamera = !proc.running && proc.standby === true && startupDeadline > Date.now();
  // The back end's retry truth (defect D7, walk 2026-12-22): during a camera
  // retry cycle /api/ai/process answers running=false (the standby child is
  // alive with its camera closed) but the cycle is not over, so the page must
  // not fall back to the idle sentence. cameraRetrying is true from the
  // scheduled retry until the camera opens, the retries are used up, or a
  // stop/start cancels the cycle. cycleOpening drives the button, the Service
  // badge and the preview sentence: the page follows the back end, never a
  // timer of its own.
  // openingCamera is also part of the cycle truth for the button and badge:
  // from the Start click until the first camera error (about 12 s in the
  // walk) the back end has no retry field yet, and the Start button must not
  // come back inside the cycle (defect D7). The retry sentence itself is
  // never page-made: it is proc.lastError, word for word from the server.
  const cycleOpening = proc.running || proc.cameraRetrying === true || openingCamera;
  // What to show in the error box: an immediate start/stop failure wins;
  // otherwise the server-side reason the last AI run died (e.g. the GPU
  // gate's "Incompatible hardware — GPU required"). Only shown while the
  // process is down — a fresh start clears it on the server.
  const serviceError = procError || (!proc.running && proc.lastError) || '';
  const lastUpdateLabel = ai.lastUpdate
    ? new Date(ai.lastUpdate).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '—';

  // Avatar palette mirrors the rest of the app — cycle by name hash.
  const avatarPalette = ['r', 'y', 'g', 'o', 'k', ''];
  const avatarTone = (name) => {
    if (!name) return '';
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
    return avatarPalette[Math.abs(h) % avatarPalette.length];
  };
  const initials = (name) => (name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(w => w[0]?.toUpperCase())
    .join('') || '?';

  // Used to force-remount the stream on each AI start/stop cycle so the MJPEG
  // connection is freshly negotiated (otherwise a stale cached response can
  // linger after the camera program restarts). The attempt count and the
  // retry epoch are mixed in so each retry also remounts.
  const streamKey = `${processKey}-r${currentStream.attempt}-${currentStream.retryEpoch}`;

  // Picker rows (browser video inputs, numbered laptop cameras, the typed
  // stream address) and whether the device's own list still needs a permission
  // ask before it is complete.
  const cameraPicker = buildCameraPickerOptions(cameraInfo, deviceCams);
  const canEnumerateDeviceCams = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.enumerateDevices;
  const deviceCamListIncomplete = deviceCams.length === 0 || (deviceCams.length === 1 && !deviceCams[0].deviceId);

  // Ask the laptop back end for a fresh pass-key each time the picture is (re)mounted:
  // once per AI start and once per retry, identified by streamKey. Any failure falls
  // back to the plain stream address, so local development shows the picture as before.
  useEffect(() => {
    let cancelled = false;
    const shouldShow = proc.running && proc.streamReady && stream.sessionKey === processKey;
    if (!shouldShow) {
      setStreamSrc(null);
      return undefined;
    }
    (async () => {
      try {
        const r = await fetch(aiUrl('/api/camera-ticket'), { headers: authHeaders(), signal: AbortSignal.timeout(4000) });
        const data = r.ok ? await r.json() : null;
        if (cancelled) return;
        if (data && data.exp && data.sig) {
          const joiner = STREAM_URL.includes('?') ? '&' : '?';
          setStreamSrc(`${STREAM_URL}${joiner}exp=${data.exp}&sig=${data.sig}`);
        } else {
          setStreamSrc(STREAM_URL);
        }
      } catch {
        if (!cancelled) setStreamSrc(STREAM_URL);
      }
    })();
    return () => { cancelled = true; };
  }, [streamKey, processKey, proc.running, proc.streamReady, stream.sessionKey, authHeaders]);

  return (
    <div className="live-cam-page">
      <div className="page-header">
        <div>
          <h1>
            <span className="word g">Take</span>{' '}
            <span className="word k">Attendance</span>
          </h1>
          <p className="page-subtitle">Live AI face-recognition camera feed, real-time arrival detection, and automated attendance logging.</p>
        </div>
        <div className="page-header-actions">
          <span className={`live-cam-ai-pill ${pillOn ? 'is-on' : 'is-off'}`}>
            <span className="live-cam-ai-dot" />
            {/* The pill reads "AI Online" once the live picture flows (pillOn: the child runs and its stream is ready), even before Python's own POSTs flip aiOnline; while a start cycle runs and the picture is not ready it says "Starting up…" (defect D7, T6). */}
            {pillOn ? 'AI Online' : cycleOpening ? 'Starting up…' : 'AI Offline'}
          </span>
        </div>
      </div>

      <div className="live-cam-grid">
        {/* === Annotated AI preview ======================================== */}
        <div className="card live-cam-video-card reveal reveal-1">
          <span className="tape tl" />
          <span className="tape tr" />
          <div className="card-header">
            <h2>Webcam Preview</h2>
            {proc.running && streamState === 'live' && (
              <span className="live-cam-rec">
                <span className="live-cam-rec-dot" /> live AI
              </span>
            )}
          </div>

          <div
            className={`live-cam-video-frame is-${proc.running ? streamState : 'idle'}`}
            style={streamState === 'live' && liveRatio ? { '--live-cam-ratio': liveRatio } : undefined}
          >
            {/* PID alone is insufficient: the backend must first confirm the
                MJPEG server is producing bytes. The canvas reports live only
                once a picture was really drawn (onLive, data-live marker). */}
            {proc.running && proc.streamReady && stream.sessionKey === processKey && (streamState === 'connecting' || streamState === 'live') && (
              <LiveStream
                key={streamKey}
                src={streamSrc}
                alt="Live PRISM-AI annotated face-recognition feed"
                className="live-cam-video"
                onLive={handleStreamLoad}
                onSize={handleStreamSize}
                onError={handleStreamError}
              />
            )}

            {!proc.running && (
              <div className="live-cam-overlay">
                {proc.cameraRetrying ? <Loader2 size={56} className="live-cam-spin" /> : <VideoOff size={56} />}
                {/* The cycle's story stays until the server replaces it: once the retry truth ends, the box shows the server's own final reason (lastError, the camera sentence at the end of a cycle), never a page-made idle sentence (defect D7, T6's end state). */}
                <p>{proc.available === false ? 'AI status unavailable' : proc.available === null ? 'Checking AI service…' : proc.cameraRetrying ? (proc.lastError || 'Opening the camera...') : openingCamera ? 'Opening the camera...' : (proc.lastError || 'AI service is not running')}</p>
                <small>{proc.available === false ? 'Check that the backend is running and you are signed in. No camera connection will be attempted.' : proc.available === null ? 'Waiting for the backend status check.' : proc.cameraRetrying ? 'The backend is retrying the camera by itself; the picture appears here when the camera opens. Stop AI ends the wait.' : <>Click <strong>Start AI</strong> when you are ready to use recognition. Manual attendance works without it.</>}</small>
                {proc.available === false && <button className="btn btn-outline" onClick={fetchProc}>Retry status check</button>}
              </div>
            )}

            {proc.running && (streamState === 'connecting' || streamState === 'retry') && (
              <div className="live-cam-overlay">
                <Loader2 size={48} className="live-cam-spin" />
                <p>{streamState === 'retry' ? 'Reconnecting to the camera…' : 'Waiting for the camera stream…'}</p>
                <small>The first start may take 60–90 seconds while models load. We wait up to two minutes for a ready stream before asking you to retry.</small>
              </div>
            )}

            {proc.running && streamState === 'error' && (
              <div className="live-cam-overlay live-cam-overlay-warn">
                <AlertTriangle size={56} />
                <p>Live feed unavailable</p>
                <small>The stream did not become ready in time, or repeated connections failed. Automatic preview retries have stopped. Check the backend's AI startup messages, then retry.</small>
                <button
                  className="btn btn-outline live-cam-retry"
                  type="button"
                  onClick={handleManualRetry}
                >
                  <RefreshCw size={16} /> Retry
                </button>
              </div>
            )}

            {/* This device's camera: mounted while the picked camera is one
                of this device's own cameras. Start AI saves the pick, calls
                start() through the ref before the server start, and every
                Stop path (Stop AI, leaving the page) calls stop(). Its status
                line shows in this frame area; the pictures go to Express, the
                video element stays hidden. */}
            {browserCamPicked && <DeviceCamera ref={deviceCamRef} />}
          </div>

          <p className="live-cam-caption">
            Live feed from PRISM-AI face recognition · annotated with detected students.
          </p>
        </div>

        {/* === Camera picker (choose the camera on this page) ============== */}
        <div className="live-cam-side">
        <div className="card live-cam-camera-card reveal reveal-2">
          <span className="tape tl" />
          <span className="tape tr" />
          <div className="card-header">
            <h2>Camera</h2>
          </div>

          <p className="live-cam-camera-current-row">
            <span className="live-cam-camera-key">Camera in use:</span>
            <span className="live-cam-camera-current">{cameraInfo ? cameraInfo.current : 'Checking…'}</span>
          </p>

          {cameraInfo?.canEdit ? (
            <div className="live-cam-camera-picker">
              <select
                id="live-cam-camera-select"
                className="live-cam-camera-select"
                aria-label="Connected cameras"
                value={cameraPick}
                onChange={(e) => { cameraTouchedRef.current = true; setCameraPick(e.target.value); }}
              >
                {cameraInfo.connected.length === 0 && deviceCams.length === 0 && (
                  <option value="" disabled>No connected camera found; type a stream address instead</option>
                )}
                {cameraPicker.options.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
              {cameraPick === 'custom' && (
                <input
                  type="text"
                  className="live-cam-camera-input"
                  placeholder="rtsp://user:password@192.168.1.100:554/stream"
                  value={cameraCustom}
                  onChange={(e) => setCameraCustom(e.target.value)}
                />
              )}
              <button
                type="button"
                className="btn btn-primary live-cam-camera-save"
                onClick={saveCamera}
                disabled={cameraBusy}
              >
                {cameraBusy ? <Loader2 size={16} className="live-cam-spin" /> : null}
                {cameraBusy ? 'Saving…' : 'Save camera'}
              </button>
              {canEnumerateDeviceCams && deviceCamListIncomplete && (
                <button
                  type="button"
                  className="btn btn-outline live-cam-camera-list"
                  onClick={listDeviceCameras}
                  disabled={cameraListing || cameraBusy}
                >
                  {cameraListing ? 'Looking for cameras…' : "List this device's cameras"}
                </button>
              )}
            </div>
          ) : null}

          {cameraMsg && (
            <div className="live-cam-camera-msg" role="status">{cameraMsg}</div>
          )}
          {cameraErr && (
            <div className="live-cam-camera-err" role="alert">
              <AlertTriangle size={16} />
              <span>{cameraErr}</span>
            </div>
          )}
        </div>

        {/* === AI status side panel ======================================= */}
        <div className="card live-cam-status reveal reveal-2">
          <span className="tape bl" />
          <div className="card-header">
            <h2>AI Status</h2>
          </div>

          <div className="live-cam-status-row">
            <span className="live-cam-status-key">Service</span>
            {(() => {
              if (proc.available === false) return <span className="badge badge-absent">Status unavailable</span>;
              if (proc.available === null) return <span className="badge badge-late">Checking…</span>;
              // Tri-state: process not running → Offline. Process running but
              // no detections yet → Starting. Both true → Online.
              if (aiOnline) {
                return <span className="badge badge-present">AI Online</span>;
              }
              if (cycleOpening) {
                return <span className="badge badge-late">Starting up…</span>;
              }
              return <span className="badge badge-absent">AI Offline</span>;
            })()}
          </div>

          <div className="live-cam-status-row">
            <span className="live-cam-status-key">Students tracked</span>
            <span className="live-cam-status-val">{ai.tracked}</span>
          </div>

          <div className="live-cam-status-row">
            <span className="live-cam-status-key">Last detection</span>
            <span className="live-cam-status-val mono">{lastUpdateLabel}</span>
          </div>

          <div className="live-cam-ai-controls">
            {cycleOpening ? (
              <button
                type="button"
                className="btn btn-danger live-cam-ai-btn"
                onClick={stopAi}
                disabled={procBusy}
              >
                {procBusy ? <Loader2 size={16} className="live-cam-spin" /> : <Square size={16} />}
                {procBusy ? 'Stopping…' : 'Stop AI'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary live-cam-ai-btn"
                onClick={startAi}
                disabled={procBusy || proc.available !== true}
              >
                {procBusy ? <Loader2 size={16} className="live-cam-spin" /> : <Play size={16} />}
                {procBusy ? 'Starting…' : 'Start AI'}
              </button>
            )}
            {proc.pid && (
              <span className="live-cam-ai-pid mono">PID {proc.pid}</span>
            )}
          </div>

          {serviceError && (
            <div className="live-cam-ai-error" role="alert">
              <AlertTriangle size={16} />
              <span>{serviceError}</span>
            </div>
          )}

        </div>
        </div>
      </div>

      {/* === Detections list ============================================== */}
      <div className="card live-cam-detections reveal reveal-3">
        <span className="tape tr" />
        <div className="card-header">
          <h2>Detected Students</h2>
          <span className="live-cam-detections-count">
            {detections.length} {detections.length === 1 ? 'detection' : 'detections'} today
          </span>
        </div>

        {detections.length === 0 ? (
          <div className="live-cam-empty">
            <Video size={42} />
            <p>No detections yet.</p>
            <small>The AI service will populate this list as students appear in front of the camera.</small>
          </div>
        ) : (
          <div className="live-cam-detection-list">
            {detections.map((det, i) => {
              const status = (det.status || 'present').toLowerCase();
              const sim = typeof det.similarity === 'number' ? Math.round(det.similarity * 100) : null;
              return (
                <div className={`live-cam-detection-row live-cam-detection-${i % 4}`} key={`${det.studentId ?? i}-${det.name ?? ''}-${det.timeIn ?? ''}`}>
                  <div className={`avatar ${avatarTone(det.name)}`}>{initials(det.name)}</div>
                  <div className="live-cam-detection-meta">
                    <strong>{det.name || 'Unknown student'}</strong>
                    <span className="live-cam-detection-class">
                      {det.year ? `Year ${det.year} ` : ''}{det.class || ''}
                    </span>
                  </div>
                  <span
                    className={`badge badge-${status === 'late' ? 'late' : status === 'absent' ? 'absent' : 'present'}`}
                    title={det.manualMark ? 'Marked by a teacher (overrides the camera)' : undefined}
                  >
                    {status}
                  </span>
                  <span className="live-cam-detection-time mono">{det.timeIn || '—'}</span>
                  {sim !== null && (
                    <span className="live-cam-detection-sim" title="Face match confidence">
                      {sim}% match
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
