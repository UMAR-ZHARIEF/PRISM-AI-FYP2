import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { aiUrl } from '../lib/api';
import { cameraErrorText, DEVICE_BUSY_TEXT } from '../pages/browserCameraErrors';

// The stream picture is capped in the browser, not the camera: frames are
// drawn onto a canvas at most 1280 px wide (the enrolment path caps the
// same way). At most 10 frames a second, and never two POSTs at once: a
// new POST starts only after the previous one answered.
const FRAME_MAX_WIDTH = 1280;
const FRAME_WIDTH_IDEAL = 1280;
const FRAME_HEIGHT_IDEAL = 720;
const JPEG_QUALITY = 0.7;
const FRAME_MIN_INTERVAL_MS = 100;

const WAITING_TEXT = "Waiting for this device's camera...";

// This device's camera: asks the back end for a session ticket, opens the
// device's webcam, and streams JPEG frames to the back end one POST at a
// time. The picture on screen still comes from the recognition stream
// (LiveStream); this component only feeds the camera in. The parent page
// drives it through the ref: start() and stop().
const DeviceCamera = forwardRef(function DeviceCamera(_, ref) {
  const { session } = useAuth();
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const timerRef = useRef(null);
  const runningRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const inFlightRef = useRef(false);
  const sessionIdRef = useRef('');
  const settleRef = useRef(null); // settles start() at the first accepted frame
  const pendingStartRef = useRef(null);
  const targetDeviceIdRef = useRef('');
  const latestRef = useRef({});
  // The status line stays empty until a start begins: doStart sets
  // WAITING_TEXT, stop() clears it back to empty.
  const [statusText, setStatusText] = useState('');

  // Same request headers as EnrollmentCamera: JSON body plus the JWT.
  const authHeaders = () => {
    const token = session?.access_token;
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  // Same server-sentence reader as EnrollmentCamera: the page shows the
  // back end's words, never one it made up.
  const parseErrorMessage = async (res) => {
    try {
      const body = await res.json();
      return body?.message || body?.error || 'The back end did not answer. Check the back-end connection and your sign-in session, then try again.';
    } catch {
      return 'The back end did not answer. Check the back-end connection and your sign-in session, then try again.';
    }
  };

  // Wrap a failure so start() always rejects with the sentence the page
  // should show (server copy, cameraErrorText copy).
  const displayError = (text) => Object.assign(new Error(text), { isDisplayCopy: true });

  const clearLoopTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const stopTracks = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    const video = videoRef.current;
    if (video) video.srcObject = null;
  };

  // Fire-and-forget session end; keepalive so it survives a closing page.
  const endSessionOnServer = (id) => {
    if (!id) return;
    fetch(aiUrl('/api/ai/device/session'), {
      method: 'DELETE',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: id }),
      keepalive: true,
    }).catch(() => {});
  };

  // Stops the frame loop, the camera tracks, and the back-end session.
  const haltCamera = () => {
    runningRef.current = false;
    clearLoopTimer();
    stopTracks();
    const id = sessionIdRef.current;
    sessionIdRef.current = '';
    if (id) endSessionOnServer(id);
    inFlightRef.current = false;
  };

  const captureFrame = () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth) return null;
    const scale = Math.min(1, FRAME_MAX_WIDTH / video.videoWidth);
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);
    let canvas = canvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvasRef.current = canvas;
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    canvas.getContext('2d').drawImage(video, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  };

  const scheduleNextFrame = (delay = FRAME_MIN_INTERVAL_MS) => {
    if (!runningRef.current) return;
    timerRef.current = setTimeout(() => {
      sendFrame();
    }, delay);
  };

  const handleFrameBusy = () => {
    // The session was refused (unknown, or another one is live): the loop
    // and the camera stop, and the status line carries the busy sentence.
    // A 409 that arrives only because THIS page is stopping (stop() has
    // already ended the session and cleared the line) stays silent.
    if (stopRequestedRef.current) return;
    haltCamera();
    setStatusText(DEVICE_BUSY_TEXT);
    const settle = settleRef.current;
    settleRef.current = null;
    if (settle) settle.reject(displayError(DEVICE_BUSY_TEXT));
  };

  const sendFrame = async () => {
    if (!runningRef.current || inFlightRef.current) return;
    const image = captureFrame();
    if (!image) {
      scheduleNextFrame();
      return;
    }
    inFlightRef.current = true;
    const startedAt = Date.now();
    try {
      const res = await fetch(aiUrl('/api/ai/device/frame'), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ sessionId: sessionIdRef.current, image }),
      });
      if (res.status === 409) {
        handleFrameBusy();
        return;
      }
      if (res.ok) {
        // The first accepted frame resolves start().
        const settle = settleRef.current;
        settleRef.current = null;
        if (settle) settle.resolve();
      }
    } catch (err) {
      // One missed POST is not fatal: the loop keeps going, and the back
      // end's silence watch clears a dead session by itself.
      console.warn('DeviceCamera: frame post failed', err);
    } finally {
      inFlightRef.current = false;
      if (runningRef.current) {
        const wait = Math.max(0, FRAME_MIN_INTERVAL_MS - (Date.now() - startedAt));
        scheduleNextFrame(wait);
      }
    }
  };

  const abortFailure = () => {
    // stop() during start(): the abort goes through the same error-copy
    // path as any other failure, keyed by the DOMException's name.
    return displayError(cameraErrorText(new DOMException('The device camera start was stopped.', 'AbortError')));
  };

  const doStart = async () => {
    try {
      stopRequestedRef.current = false;
      setStatusText(WAITING_TEXT);

      // 1. A session ticket; the back end answers 409 with its own
      //    sentence when another tab already holds the device camera.
      const res = await fetch(aiUrl('/api/ai/device/ticket'), { headers: authHeaders() });
      if (res.status === 409) {
        const body = await res.json().catch(() => ({}));
        throw displayError(body?.error || DEVICE_BUSY_TEXT);
      }
      if (!res.ok) {
        throw displayError(await parseErrorMessage(res));
      }
      const ticket = await res.json().catch(() => ({}));
      sessionIdRef.current = ticket?.sessionId || '';
      if (stopRequestedRef.current) throw abortFailure();

      // 2. The device's webcam, opened like the enrolment path opens it.
      if (!navigator.mediaDevices?.getUserMedia) {
        throw displayError(cameraErrorText(new Error('camera unsupported')));
      }
      let stream;
      try {
        // The teacher's picked camera, when one was named; otherwise the
        // browser's own default camera.
        const chosenDeviceId = targetDeviceIdRef.current;
        const video = chosenDeviceId
          ? { deviceId: { exact: chosenDeviceId }, width: { ideal: FRAME_WIDTH_IDEAL }, height: { ideal: FRAME_HEIGHT_IDEAL } }
          : { width: { ideal: FRAME_WIDTH_IDEAL }, height: { ideal: FRAME_HEIGHT_IDEAL } };
        stream = await navigator.mediaDevices.getUserMedia({ video });
      } catch (err) {
        // Any camera failure rejects start() with the copy keyed by the
        // error name (plain HTTP and the fallback included).
        throw displayError(cameraErrorText(err));
      }
      if (stopRequestedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        throw abortFailure();
      }
      streamRef.current = stream;
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        video.play().catch(() => {});
      }
      runningRef.current = true;

      // 3. The frame loop; start() resolves at the first accepted frame.
      await new Promise((resolve, reject) => {
        settleRef.current = { resolve, reject };
        scheduleNextFrame(0);
      });
    } catch (err) {
      haltCamera();
      const text = err?.isDisplayCopy ? err.message : cameraErrorText(err);
      setStatusText(text);
      throw displayError(text);
    }
  };

  const start = (deviceId) => {
    targetDeviceIdRef.current = typeof deviceId === 'string' ? deviceId : '';
    if (runningRef.current) return Promise.resolve();
    if (pendingStartRef.current) return pendingStartRef.current;
    const pending = doStart().finally(() => {
      pendingStartRef.current = null;
    });
    pendingStartRef.current = pending;
    return pending;
  };

  const stop = () => {
    stopRequestedRef.current = true;
    const settle = settleRef.current;
    settleRef.current = null;
    haltCamera();
    setStatusText('');
    if (settle) settle.reject(abortFailure());
  };

  // The always-on listeners read fresh values through this ref without
  // re-running their effects.
  useEffect(() => {
    latestRef.current = { endSessionOnServer };
  });

  // A hidden tab must not leave a live session behind: the same DELETE as
  // stop(), sent with keepalive so it survives the page going away.
  useEffect(() => {
    const onHide = () => {
      const id = sessionIdRef.current;
      if (id) latestRef.current.endSessionOnServer?.(id);
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  // Unmount cleanup: stop the loop and the tracks, end the session. The
  // values come from the ref, so the effect never needs to re-run.
  useEffect(() => () => {
    runningRef.current = false;
    if (timerRef.current) clearTimeout(timerRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    const id = sessionIdRef.current;
    sessionIdRef.current = '';
    if (id) latestRef.current.endSessionOnServer?.(id);
  }, []);

  useImperativeHandle(ref, () => ({ start, stop }));

  return (
    <>
      {statusText ? (
        <div className="live-cam-device-status" role="status">{statusText}</div>
      ) : null}
      <video
        ref={videoRef}
        className="live-cam-device-video"
        playsInline
        muted
        style={{ display: 'none' }}
      />
    </>
  );
});

export default DeviceCamera;
