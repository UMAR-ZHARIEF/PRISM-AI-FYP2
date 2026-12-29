// Tests for server/cameraPick.js: the pure logic behind choosing the camera
// on the Camera page. Everything here runs on synthetic strings only: no .env
// on disk is read or written and no camera is ever opened.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  BROWSER_CAMERA_VALUE,
  isValidCameraValue,
  replaceCameraLine,
  describeCameraValue,
} = require('./cameraPick');

test('isValidCameraValue accepts a webcam number', () => {
  assert.equal(isValidCameraValue('0'), true);
  assert.equal(isValidCameraValue(' 2 '), true);
});

test('isValidCameraValue accepts a stream address with an allowed scheme', () => {
  assert.equal(isValidCameraValue('rtsp://a:b@1.2.3.4:554/s'), true);
  assert.equal(isValidCameraValue('https://x/y'), true);
});

test('isValidCameraValue rejects empty, text, other schemes, one slash and non-numbers', () => {
  assert.equal(isValidCameraValue(''), false);
  assert.equal(isValidCameraValue('abc'), false);
  assert.equal(isValidCameraValue('ftp://x'), false);
  assert.equal(isValidCameraValue('rtsp:/x'), false);
  assert.equal(isValidCameraValue('-1'), false);
});

test('isValidCameraValue accepts the literal browser and rejects other spellings', () => {
  assert.equal(isValidCameraValue('browser'), true);
  assert.equal(isValidCameraValue('  browser  '), true);
  // Any other spelling (capital, padded inside, partial) is not the literal.
  assert.equal(isValidCameraValue('Browser'), false);
  assert.equal(isValidCameraValue('BROWSER'), false);
  assert.equal(isValidCameraValue('mybrowser'), false);
});

test('BROWSER_CAMERA_VALUE is exported and equals the literal browser', () => {
  assert.equal(BROWSER_CAMERA_VALUE, 'browser');
});

test('replaceCameraLine swaps one CAMERA_INDEX line in place, other lines byte for byte', () => {
  const before = 'SCHOOL=Demo School\nCAMERA_INDEX=0\nTOKEN=keep-me\n';
  const after = replaceCameraLine(before, 'rtsp://user:pass@192.168.1.7:554/main');
  assert.equal(after, 'SCHOOL=Demo School\nCAMERA_INDEX=rtsp://user:pass@192.168.1.7:554/main\nTOKEN=keep-me\n');
  assert.equal(after.split('\n').filter((l) => l.startsWith('CAMERA_INDEX=')).length, 1);
});

test('replaceCameraLine ends with exactly one CAMERA_INDEX line when the file had two', () => {
  const before = 'CAMERA_INDEX=0\nA=1\nCAMERA_INDEX=2\nB=3\n';
  const after = replaceCameraLine(before, '3');
  assert.equal(after, 'A=1\nCAMERA_INDEX=3\nB=3\n');
  assert.equal(after.split('\n').filter((l) => l.startsWith('CAMERA_INDEX=')).length, 1);
});

test('replaceCameraLine appends the line when the file had none', () => {
  assert.equal(replaceCameraLine('A=1\nB=2\n', '1'), 'A=1\nB=2\nCAMERA_INDEX=1\n');
  // No trailing newline in the file: the new line is simply the last line.
  assert.equal(replaceCameraLine('A=1\nB=2', '1'), 'A=1\nB=2\nCAMERA_INDEX=1');
});

test('replaceCameraLine keeps a CRLF file CRLF', () => {
  const before = 'A=1\r\nCAMERA_INDEX=0\r\nB=2\r\n';
  const after = replaceCameraLine(before, 'rtsp://x/y');
  assert.equal(after, 'A=1\r\nCAMERA_INDEX=rtsp://x/y\r\nB=2\r\n');
  assert.equal((after.match(/\r\n/g) || []).length, 3);
});

test('replaceCameraLine writes the value without quotes and keeps inner characters', () => {
  // The old line carries quotes; the new one must not, and the value is
  // written exactly as given (the route validates before it calls this).
  const after = replaceCameraLine('CAMERA_INDEX="0"\n', 'rtsp://a b@host/s');
  assert.equal(after, 'CAMERA_INDEX=rtsp://a b@host/s\n');
});

test('describeCameraValue labels a webcam number as Camera N', () => {
  assert.equal(describeCameraValue(3), 'Camera 3');
  assert.equal(describeCameraValue('12'), 'Camera 12');
});

test('describeCameraValue hides the user and password of a stream address', () => {
  const label = describeCameraValue('rtsp://user:secret@192.168.1.7:554/main');
  assert.equal(label, 'rtsp://***@192.168.1.7:554/main');
  assert.ok(!label.includes('secret'), 'the password never appears');
  assert.ok(!label.includes('user:'), 'the user never appears');
});

test('describeCameraValue shows a stream address without credentials as-is', () => {
  assert.equal(describeCameraValue('https://school.local/stream'), 'https://school.local/stream');
});

test('describeCameraValue labels the literal browser as This device\'s camera', () => {
  assert.equal(describeCameraValue('browser'), "This device's camera");
  // No device label and no brand anywhere in the label.
  assert.ok(!describeCameraValue('browser').includes('Camera 0'));
});

test('describeCameraValue shows Not set for empty or unusable values', () => {
  assert.equal(describeCameraValue(''), 'Not set');
  assert.equal(describeCameraValue(undefined), 'Not set');
  assert.equal(describeCameraValue(null), 'Not set');
  assert.equal(describeCameraValue('abc'), 'Not set');
});
