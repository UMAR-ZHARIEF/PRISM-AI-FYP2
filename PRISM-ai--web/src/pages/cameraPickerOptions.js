// Pure logic for the Camera page's camera picker (Camera.jsx). Kept free of
// React so it stays unit-testable: given the GET /api/camera read it returns
// the option rows and the value the select must show.

// Select value for the extra option that stands for the camera really in use
// when the back end line holds anything that is not one of the listed cameras
// (a stream address, or a webcam number the list does not show). Saving while
// it is selected changes nothing: the real value, which may carry credentials,
// never reaches the browser, so there is nothing safe to send back.
export const CURRENT_CAMERA_VALUE = 'current';

// Build the picker's option rows and the value the select must show. The
// selected value is ALWAYS the camera really in use: when the back end line
// holds a webcam number that is in the connected list, that number's option;
// otherwise the extra "Current camera: stream address" option at the top of
// the list. The address itself never appears in an option text; the masked
// address stays in the "Camera in use:" row on the card. Camera options are
// numbered only: the device's own label never shows, so no brand name can
// reach the screen.
export function buildCameraPickerOptions(cameraInfo) {
  const connected = Array.isArray(cameraInfo?.connected) ? cameraInfo.connected : [];
  const index = typeof cameraInfo?.index === 'number' ? cameraInfo.index : null;
  const listed = index !== null && connected.some((c) => c.index === index);
  const options = [];
  if (!listed) {
    options.push({ value: CURRENT_CAMERA_VALUE, label: 'Current camera: stream address' });
  }
  connected.forEach((c) => options.push({ value: String(c.index), label: `Camera ${c.index}` }));
  options.push({ value: 'custom', label: 'Another camera (stream address)' });
  return { options, selected: listed ? String(index) : CURRENT_CAMERA_VALUE };
}
