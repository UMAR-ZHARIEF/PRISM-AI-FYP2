// Tests for the cameraSource() helper in server.js: the camera choice must be
// re-read from server/.env on every camera start, so switching between a USB
// webcam index and an RTSP address needs no back-end restart (edit .env, then
// Stop AI and Start AI). server.js has no module.exports, so the function is
// extracted from the source text and evaluated in a sandbox whose __dirname
// points at a temporary folder. The temp folders are deliberately never
// deleted afterwards.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const match = serverJs.match(/function cameraSource\(\) \{[\s\S]*?\n\}/);
assert.ok(match, 'cameraSource() function found verbatim in server.js source text');
// The extracted function references path, fs, require, process and __dirname,
// so all five are supplied as sandbox parameters.
const makeCameraSource = new Function(
  'path', 'fs', 'require', 'process', '__dirname',
  `return (${match[0]});`
);

// envDir holds a .env rewritten per case; emptyDir stays empty for the
// missing-.env case. Neither folder is ever deleted.
const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-source-test-env-'));
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-source-test-empty-'));

// envContent null means: no .env file at all. envValue undefined means: leave
// process.env.CAMERA_INDEX unset. Both are restored after each call.
function cameraSourceWith(envContent, envValue) {
  const saved = process.env.CAMERA_INDEX;
  try {
    if (envValue === undefined) delete process.env.CAMERA_INDEX;
    else process.env.CAMERA_INDEX = envValue;
    if (envContent !== null) fs.writeFileSync(path.join(envDir, '.env'), envContent);
    const cameraSource = makeCameraSource(path, fs, require, process, envContent === null ? emptyDir : envDir);
    return cameraSource();
  } finally {
    if (saved === undefined) delete process.env.CAMERA_INDEX;
    else process.env.CAMERA_INDEX = saved;
  }
}

test('an RTSP address in .env is returned as-is', () => {
  assert.equal(
    cameraSourceWith('CAMERA_INDEX=rtsp://u:p@192.168.1.18:554/stream1\n', undefined),
    'rtsp://u:p@192.168.1.18:554/stream1'
  );
});

test('the last CAMERA_INDEX line in .env wins', () => {
  assert.equal(
    cameraSourceWith('CAMERA_INDEX=0\nCAMERA_INDEX=rtsp://u:p@192.168.1.18:554/stream1\n', undefined),
    'rtsp://u:p@192.168.1.18:554/stream1'
  );
});

test('a device index in .env is returned as a string', () => {
  assert.equal(cameraSourceWith('CAMERA_INDEX=1\n', undefined), '1');
});

test('the literal browser as the last CAMERA_INDEX line in .env is returned as-is', () => {
  assert.equal(cameraSourceWith('CAMERA_INDEX=0\nCAMERA_INDEX=browser\n', undefined), 'browser');
});

test('no CAMERA_INDEX line in .env falls back to the real environment', () => {
  assert.equal(cameraSourceWith('PORT=3001\n', '2'), '2');
});

test('no .env file and no environment value falls back to camera 0', () => {
  assert.equal(cameraSourceWith(null, undefined), '0');
});
