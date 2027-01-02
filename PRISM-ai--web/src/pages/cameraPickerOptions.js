// Pure logic for the Camera page's camera picker (Camera.jsx). Kept free of
// React and browser calls so it stays unit-testable: given the GET /api/camera
// read and the list of cameras this device reports, it returns the option rows
// and the value the select must show.
//
// The page offers two kinds of camera: the cameras this device reports (the
// browser enumerates them; the teacher's laptop camera is usually the first
// one) and the cameras the back end knows about (the "connected" list of the
// AI machine). Device camera rows never show the device's own label, so no
// brand or model name can reach the screen.

// Select value for the extra option that stands for the camera really in use
// when the back end line holds anything that is not one of the listed cameras
// (a stream address, or a webcam number the list does not show). Saving while
// it is selected changes nothing: the real value, which may carry credentials,
// never reaches the browser, so there is nothing safe to send back.
export const CURRENT_CAMERA_VALUE = 'current';

// Select value for the option standing for this device's own camera, opened by
// the teacher's browser: the back end camera line holds the literal browser
// (server cameraPick.js BROWSER_CAMERA_VALUE) and the page opens the camera
// itself with getUserMedia instead of the server opening one. Saving while it
// is selected writes the literal browser to the camera line.
export const BROWSER_CAMERA_VALUE = 'browser';

// Prefix of the select values that stand for a camera this device reports. The
// number after the prefix is the entry's position in the enumerateDevices()
// list, so the option value stays stable even though the device ids change
// between browser sessions.
export const DEVICE_PICK_PREFIX = 'device:';

// True when the select value stands for one of this device's cameras.
export function isDevicePick(value) {
  return typeof value === 'string' && value.startsWith(DEVICE_PICK_PREFIX);
}

// Position of the device camera a select value stands for, or -1 when the value
// is not a device pick. A malformed or out of range index also gives -1: the
// caller then falls back to the browser's default camera.
export function deviceIndexFromPick(value) {
  if (!isDevicePick(value)) return -1;
  const rest = value.slice(DEVICE_PICK_PREFIX.length);
  if (!/^\d+$/.test(rest)) return -1;
  const index = Number(rest);
  return Number.isSafeInteger(index) ? index : -1;
}

// The value to write into the back end's camera line for a pick. Device picks
// and the browser option both save the literal browser: the back end then
// tells the page to open whatever camera the browser offers, which is the same
// camera the teacher picked on this device. The current-camera option saves
// nothing at all (null means "no request"), because its real value may carry
// credentials and never reaches the browser. The custom option saves the typed
// stream address trimmed; anything else is a laptop camera number.
export function pickToSavedValue(pick, cameraCustom) {
  if (isDevicePick(pick) || pick === BROWSER_CAMERA_VALUE) return BROWSER_CAMERA_VALUE;
  if (pick === CURRENT_CAMERA_VALUE) return null;
  if (pick === 'custom') return String(cameraCustom ?? '').trim();
  return String(pick);
}

// The device id the browser must open for a pick, or undefined for every other
// pick. An empty id (the browser hides ids until camera permission is granted)
// becomes undefined on purpose: the browser then opens its default camera
// instead of failing on an empty constraint.
export function pickedDeviceId(deviceCams, pick) {
  if (!isDevicePick(pick)) return undefined;
  const list = Array.isArray(deviceCams) ? deviceCams : [];
  const index = deviceIndexFromPick(pick);
  const id = index >= 0 ? list[index]?.deviceId : undefined;
  return id || undefined;
}

// Build the picker's option rows and the value the select must show. The
// options run: this device's cameras, the browser option when the back end line
// already names this device's camera and this device reports none, the back
// end's connected laptop cameras, the extra current-camera row for an unlisted
// stream value, and the custom address row last. The selected value is this
// device's first camera whenever the device reports one: the teacher's own
// camera is what Start opens, even when the back end line holds another camera.
export function buildCameraPickerOptions(cameraInfo, deviceCams) {
  const devices = Array.isArray(deviceCams) ? deviceCams : [];
  const connected = Array.isArray(cameraInfo?.connected) ? cameraInfo.connected : [];
  const index = typeof cameraInfo?.index === 'number' ? cameraInfo.index : null;
  const listed = index !== null && connected.some((c) => c.index === index);
  // The back end labels the literal browser value as "This device's camera"
  // (server cameraPick.js describeCameraValue); that row means the teacher's
  // own camera is the camera really in use.
  const isBrowser = cameraInfo?.current === "This device's camera";
  const current = typeof cameraInfo?.current === 'string' ? cameraInfo.current : '';
  const unlisted = current.length > 0 && !isBrowser && !listed;

  const options = [];
  devices.forEach((_, i) => options.push({
    value: `${DEVICE_PICK_PREFIX}${i}`,
    label: devices.length > 1 ? `This device's camera ${i + 1}` : "This device's camera",
  }));
  if (isBrowser && devices.length === 0) {
    options.push({ value: BROWSER_CAMERA_VALUE, label: "This device's camera" });
  }
  connected.forEach((c) => options.push({ value: String(c.index), label: `Camera ${c.index}` }));
  if (unlisted) {
    options.push({ value: CURRENT_CAMERA_VALUE, label: 'Current camera: stream address' });
  }
  options.push({ value: 'custom', label: 'Another camera (stream address)' });

  let selected;
  if (devices.length > 0) selected = `${DEVICE_PICK_PREFIX}0`;
  else if (listed) selected = String(index);
  else if (isBrowser) selected = BROWSER_CAMERA_VALUE;
  else if (unlisted) selected = CURRENT_CAMERA_VALUE;
  else selected = options[0]?.value ?? 'custom';

  return { options, selected };
}
