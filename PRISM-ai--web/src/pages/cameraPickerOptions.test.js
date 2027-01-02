import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENT_CAMERA_VALUE,
  BROWSER_CAMERA_VALUE,
  DEVICE_PICK_PREFIX,
  isDevicePick,
  deviceIndexFromPick,
  pickToSavedValue,
  pickedDeviceId,
  buildCameraPickerOptions,
} from './cameraPickerOptions.js';

const NEUTRAL_LABELS = new Set([
  "This device's camera",
  "This device's camera 1",
  "This device's camera 2",
  "This device's camera 3",
  "Camera 0",
  "Camera 1",
  'Current camera: stream address',
  'Another camera (stream address)',
]);

const labels = (options) => options.map((o) => o.label);
const values = (options) => options.map((o) => o.value);

const threeDevices = [{ deviceId: 'id-a' }, { deviceId: 'id-b' }, { deviceId: 'id-c' }];
const laptopCameras = { current: 'Camera 0', index: 0, connected: [{ index: 0 }, { index: 1 }] };

test('three device cameras come first with numbered labels and win the selection', () => {
  const { options, selected } = buildCameraPickerOptions(laptopCameras, threeDevices);
  assert.deepEqual(values(options), ['device:0', 'device:1', 'device:2', '0', '1', 'custom']);
  assert.deepEqual(labels(options), [
    "This device's camera 1",
    "This device's camera 2",
    "This device's camera 3",
    'Camera 0',
    'Camera 1',
    'Another camera (stream address)',
  ]);
  assert.equal(selected, 'device:0');
  assert.equal(selected, options[0].value);
});

test('a single anonymous device entry is labelled without a number and stays selected', () => {
  const { options, selected } = buildCameraPickerOptions(laptopCameras, [{ deviceId: '' }]);
  assert.deepEqual(values(options), ['device:0', '0', '1', 'custom']);
  assert.equal(labels(options)[0], "This device's camera");
  assert.equal(selected, 'device:0');
});

test('device cameras listed first displace a saved laptop camera in the selection', () => {
  const savedLaptop = { current: 'Camera 1', index: 1, connected: [{ index: 0 }, { index: 1 }] };
  const withoutDevices = buildCameraPickerOptions(savedLaptop, null);
  assert.equal(withoutDevices.selected, '1');
  assert.equal(values(withoutDevices.options).includes('device:0'), false);

  const withDevices = buildCameraPickerOptions(savedLaptop, threeDevices);
  assert.equal(withDevices.selected, 'device:0');
});

test('no device cameras and a saved laptop index selects that index', () => {
  const { options, selected } = buildCameraPickerOptions(laptopCameras, []);
  assert.deepEqual(values(options), ['0', '1', 'custom']);
  assert.deepEqual(labels(options), ['Camera 0', 'Camera 1', 'Another camera (stream address)']);
  assert.equal(selected, '0');
});

test('no device cameras and an unlisted stream selects the current-camera row', () => {
  const info = { current: 'rtsp://example.invalid/live', index: null, connected: [{ index: 0 }] };
  const { options, selected } = buildCameraPickerOptions(info, undefined);
  assert.deepEqual(values(options), ['0', CURRENT_CAMERA_VALUE, 'custom']);
  assert.equal(labels(options)[1], 'Current camera: stream address');
  assert.equal(selected, CURRENT_CAMERA_VALUE);
  assert.equal(labels(options).some((l) => l.includes('rtsp')), false);
});

test('no device cameras and a saved browser camera selects the browser row', () => {
  const info = { current: "This device's camera", index: null, connected: [{ index: 0 }] };
  const { options, selected } = buildCameraPickerOptions(info, []);
  assert.deepEqual(values(options), [BROWSER_CAMERA_VALUE, '0', 'custom']);
  assert.equal(labels(options)[0], "This device's camera");
  assert.equal(selected, BROWSER_CAMERA_VALUE);
});

test('no browser row is offered once the device reports its own cameras', () => {
  const info = { current: "This device's camera", index: null, connected: [] };
  const { options, selected } = buildCameraPickerOptions(info, [{ deviceId: 'id-a' }]);
  assert.deepEqual(values(options), ['device:0', 'custom']);
  assert.equal(selected, 'device:0');
});

test('an empty camera read still offers the custom row and selects it', () => {
  const { options, selected } = buildCameraPickerOptions(null, null);
  assert.deepEqual(values(options), ['custom']);
  assert.equal(selected, 'custom');
});

test('device pick values are recognised and indexed', () => {
  assert.equal(isDevicePick('device:0'), true);
  assert.equal(isDevicePick('0'), false);
  assert.equal(isDevicePick(BROWSER_CAMERA_VALUE), false);
  assert.equal(isDevicePick(undefined), false);
  assert.equal(deviceIndexFromPick('device:3'), 3);
  assert.equal(deviceIndexFromPick('device:0'), 0);
  assert.equal(deviceIndexFromPick('device:x'), -1);
  assert.equal(deviceIndexFromPick('device:'), -1);
  assert.equal(deviceIndexFromPick('0'), -1);
  assert.equal(deviceIndexFromPick(null), -1);
  assert.equal(DEVICE_PICK_PREFIX, 'device:');
});

test('pickToSavedValue maps each pick to the value written to the camera line', () => {
  assert.equal(pickToSavedValue('device:0', ''), 'browser');
  assert.equal(pickToSavedValue('device:2', 'typed'), 'browser');
  assert.equal(pickToSavedValue(BROWSER_CAMERA_VALUE, ''), 'browser');
  assert.equal(pickToSavedValue(CURRENT_CAMERA_VALUE, 'typed'), null);
  assert.equal(pickToSavedValue('0', ''), '0');
  assert.equal(pickToSavedValue('3', ''), '3');
  assert.equal(pickToSavedValue('custom', '  rtsp://example.invalid/live  '), 'rtsp://example.invalid/live');
  assert.equal(pickToSavedValue('custom', undefined), '');
});

test('pickedDeviceId returns the matching id and undefined for every other case', () => {
  assert.equal(pickedDeviceId(threeDevices, 'device:0'), 'id-a');
  assert.equal(pickedDeviceId(threeDevices, 'device:2'), 'id-c');
  assert.equal(pickedDeviceId([{ deviceId: '' }], 'device:0'), undefined);
  assert.equal(pickedDeviceId(threeDevices, 'device:5'), undefined);
  assert.equal(pickedDeviceId(threeDevices, '0'), undefined);
  assert.equal(pickedDeviceId(threeDevices, BROWSER_CAMERA_VALUE), undefined);
  assert.equal(pickedDeviceId(threeDevices, CURRENT_CAMERA_VALUE), undefined);
  assert.equal(pickedDeviceId(threeDevices, 'custom'), undefined);
  assert.equal(pickedDeviceId(null, 'device:0'), undefined);
});

test('every option label is one of the neutral strings', () => {
  const scenarios = [
    buildCameraPickerOptions(laptopCameras, threeDevices),
    buildCameraPickerOptions(laptopCameras, [{ deviceId: '' }]),
    buildCameraPickerOptions(laptopCameras, []),
    buildCameraPickerOptions({ current: 'rtsp://example.invalid/live', index: null, connected: [{ index: 0 }] }, []),
    buildCameraPickerOptions({ current: "This device's camera", index: null, connected: [] }, []),
    buildCameraPickerOptions(null, null),
  ];
  scenarios.forEach(({ options, selected }) => {
    options.forEach((o) => {
      assert.equal(NEUTRAL_LABELS.has(o.label), true, `unexpected label: ${o.label}`);
      assert.equal(/[A-Z]{3,}|™|®/.test(o.label), false, `brand-like label: ${o.label}`);
    });
    assert.equal(options.some((o) => o.value === selected), true, `selected value missing: ${selected}`);
    assert.equal(options[options.length - 1].value, 'custom');
  });
});
