// Camera picker: the camera is chosen on the Camera page instead of by
// editing the CAMERA_INDEX line in a file. The camera is whatever
// CAMERA_INDEX holds: a webcam number, a stream address, or the literal
// browser (this device's own webcam through the teacher's browser).
'use strict';

const { execFile } = require('child_process');

// The literal value standing for this device's own webcam, opened by the
// teacher's browser ("This device's camera" on the Camera page).
const BROWSER_CAMERA_VALUE = 'browser';

// A camera value is a webcam number (all digits), the literal browser, or a
// stream address with one of these schemes. Nothing else is accepted.
const CAMERA_SCHEMES = ['rtsp', 'rtsps', 'http', 'https'];

// True when v is a usable camera value: a trimmed non-empty string that is
// either all digits (a webcam number), the literal browser
// (BROWSER_CAMERA_VALUE), or a URL whose scheme is rtsp, rtsps, http or
// https. Everything else (empty, text, another spelling of browser, another
// scheme, a single slash) is rejected.
function isValidCameraValue(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  if (/^\d+$/.test(s)) return true;
  if (s === BROWSER_CAMERA_VALUE) return true;
  const m = /^([a-z][a-z0-9+.-]*):\/\/(\S+)$/i.exec(s);
  return m !== null && CAMERA_SCHEMES.includes(m[1].toLowerCase());
}

// Rewrite the CAMERA_INDEX line inside a .env text. Every line starting with
// CAMERA_INDEX= (after optional spaces) is removed and exactly one line
// CAMERA_INDEX=<value> stands where the LAST such line stood; when there was
// none, the line is appended after the last line. Other lines stay byte for
// byte, the file's CRLF versus LF style is detected from the text and kept,
// and the value is written exactly as given (no quotes added, no inner
// characters trimmed). The caller validates the value first.
function replaceCameraLine(envText, value) {
  const text = String(envText);
  const eol = text.indexOf('\r\n') !== -1 ? '\r\n' : '\n';
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const isCameraLine = (l) => /^\s*CAMERA_INDEX=/.test(l);
  let lastIdx = -1;
  lines.forEach((l, i) => { if (isCameraLine(l)) lastIdx = i; });
  const out = [];
  lines.forEach((l, i) => {
    if (!isCameraLine(l)) out.push(l);
    else if (i === lastIdx) out.push(`CAMERA_INDEX=${value}`);
  });
  if (lastIdx === -1) {
    const newLine = `CAMERA_INDEX=${value}`;
    // A final empty element means the text ended with a newline: keep it last
    // so the new line does not glue onto the file's final newline.
    if (out.length && out[out.length - 1] === '') out.splice(out.length - 1, 0, newLine);
    else out.push(newLine);
  }
  return out.join(eol);
}

// Label for an administrator's screen. A webcam number shows as "Camera N";
// the literal browser shows "This device's camera"; a stream address keeps
// its scheme but hides everything between '://' and the LAST '@' (a password
// may itself contain '@'), so a password never appears; anything else
// (nothing set, unusable text) shows "Not set".
function describeCameraValue(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (!s) return 'Not set';
  if (/^\d+$/.test(s)) return `Camera ${parseInt(s, 10)}`;
  if (s === BROWSER_CAMERA_VALUE) return "This device's camera";
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
  const schemeEnd = s.indexOf('://');
  if (schemeEnd === -1 || !m || !CAMERA_SCHEMES.includes(m[1].toLowerCase())) return 'Not set';
  const at = s.lastIndexOf('@');
  if (at > schemeEnd + 2) return `${s.slice(0, schemeEnd + 3)}***${s.slice(at)}`;
  return s;
}

// Connected camera devices for the picker on the Camera page. Windows only:
// it runs one PowerShell query that prints one '<index>|<name>' per line for
// devices whose PNPClass is Camera or Image, in the order Windows lists them,
// numbered from 0. The number the camera program uses follows that order on
// this machine; the user can always type a stream address instead of picking
// from this list. This NEVER opens a camera: it only reads the device list.
// On non-Windows or on any error it resolves [] so the page still works.
// Names are one line each: any line break inside a name becomes a space.
function listConnectedCameras() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve([]);
      return;
    }
    const query = "$i=0; Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPClass -eq 'Camera' -or $_.PNPClass -eq 'Image' } | ForEach-Object { ('{0}|{1}' -f $i, ($_.Name -replace '\\r?\\n', ' ')); $i++ }";
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', query], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      const list = [];
      String(stdout).split(/\r?\n/).forEach((line) => {
        const t = line.trim();
        const sep = t.indexOf('|');
        if (!t || sep === -1) return;
        const index = parseInt(t.slice(0, sep), 10);
        if (!Number.isInteger(index) || index < 0) return;
        list.push({ index, name: t.slice(sep + 1) });
      });
      resolve(list);
    });
  });
}

module.exports = {
  BROWSER_CAMERA_VALUE,
  isValidCameraValue,
  replaceCameraLine,
  describeCameraValue,
  listConnectedCameras,
};
