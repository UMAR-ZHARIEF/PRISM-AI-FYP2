// Camera-start failure copy for "This device's camera", keyed by the
// getUserMedia error name. The sentences follow the enrolment card's
// pattern (EnrollmentCamera.jsx) but name the Camera page's own controls:
// the teacher presses Start AI and Stop AI, and the Camera card has the
// camera picker.

const CAMERA_ERROR_COPY = {
  NotAllowedError: {
    title: 'Camera blocked by the browser.',
    body: 'Allow the camera from the icon at the left of the address bar, then press Start AI again.',
  },
  NotFoundError: {
    title: 'No camera found.',
    body: 'Plug a webcam into this device, or pick another camera on the Camera card.',
  },
  NotReadableError: {
    title: 'The camera is used by another app.',
    body: 'Close the other app (video call, camera app), then press Start AI again.',
  },
  OverconstrainedError: {
    title: 'No camera found.',
    body: 'Plug a webcam into this device, or pick another camera on the Camera card.',
  },
  SecurityError: {
    title: 'Camera blocked by the browser.',
    body: 'Allow the camera from the icon at the left of the address bar, then press Start AI again.',
  },
  TrackStartError: {
    title: 'The camera is used by another app.',
    body: 'Close the other app (video call, camera app), then press Start AI again.',
  },
};

// getUserMedia works only on HTTPS origins (localhost excepted), so a
// teacher testing over plain HTTP on the LAN would get nothing: the copy
// says so instead of a generic failure.
const PLAIN_HTTP_TEXT = 'The browser will not open the camera on a plain HTTP page. Open this site over HTTPS (or on localhost), then start again.';

// Fallback for any other error name: the raw name goes in brackets so an
// unexpected browser error is still visible (the pattern of the enrolment card).
const fallbackTextFor = (name) => `The camera could not be started. The browser reported [${name || 'UnknownError'}].`;

// One sentence per failure. A known getUserMedia error name speaks first,
// then the plain-HTTP case, then the fallback with the error name.
export const cameraErrorText = (error) => {
  const name = error?.name || '';
  const hit = CAMERA_ERROR_COPY[name];
  if (hit) return `${hit.title} ${hit.body}`;
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return PLAIN_HTTP_TEXT;
  }
  return fallbackTextFor(name);
};

export const DEVICE_SILENT_TEXT = "This device's camera stopped sending pictures.";
export const DEVICE_BUSY_TEXT = "This device's camera is already in use on another tab.";
