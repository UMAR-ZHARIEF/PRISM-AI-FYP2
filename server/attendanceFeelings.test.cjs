// The two /api/attendance handlers and a child's feelings: POST must answer
// with feelings_allowed, and GET (the live feed, which spreads liveData) must
// never carry a feeling. server.js has no module.exports, so both handlers are
// taken from the source text and run with fakes (cameraSource.test.cjs pattern).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const between = (start, end) => {
  const from = serverJs.indexOf(start);
  const to = serverJs.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1, `found "${start}" in server.js`);
  return serverJs.slice(from, to);
};
const source = [
  between('let liveData = {', '// Track which students'),
  between('function detectionKey(det)', '// The local calendar day'),
  between("app.get('/api/attendance'", '// GET /api/engagement/summary'),
].join('\n');

const ID = '00000000-0000-4000-8000-000000000001';

function makeServer({ feelingsAllowedFor, supabase = null }) {
  const routes = {};
  const app = {
    get: (_url, _guard, handler) => { routes.get = handler; },
    post: (_url, _guard, handler) => { routes.post = handler; },
  };
  const sampled = [];
  const deps = {
    app,
    supabase,
    feelingConsent: { feelingsAllowedFor },
    requireTeacher: null,
    requireBridgeKey: null,
    presentToday: new Set(),
    currentDay: '2026-12-28',
    resetIfNewDay() {},
    getAppSettings: async () => ({ late_cutoff: '08:00' }),
    SETTINGS_DEFAULTS: { late_cutoff: '08:00' },
    localDateStr: () => '2026-12-28',
    persistEngagementBatch: async (detections) => { sampled.push(...detections); },
    console: { log() {}, warn() {}, error() {} },
  };
  new Function(...Object.keys(deps), `let aiCameraRetries = 0;\n${source}`)(...Object.values(deps));
  const call = (method, body) => new Promise((resolve, reject) => {
    const res = { statusCode: 200, status(c) { res.statusCode = c; return res; }, json(b) { resolve({ status: res.statusCode, body: b }); } };
    routes[method]({ body }, res).catch(reject);
  });
  return { call, sampled };
}

const payload = {
  detections: [{
    student_uuid: ID, student_name: 'Child One', similarity_score: 0.9,
    emotion: 'happy', emotion_confidence: 0.8, engagement_state: 'attentive',
  }],
};

test('POST /api/attendance keeps its fields and adds feelings_allowed', async () => {
  const seen = [];
  const { call, sampled } = makeServer({ feelingsAllowedFor: async (d) => { seen.push(d); return [ID]; } });
  assert.deepEqual(await call('post', payload), {
    status: 200,
    body: { success: true, message: 'Processed 1 detection(s)', totalPresent: 1, feelings_allowed: [ID] },
  });
  assert.equal(seen[0], payload.detections, 'the ids come from this request');
  assert.deepEqual(sampled, payload.detections, 'the engagement sampler still runs');
  // A later tick, when the child is already marked present, still answers.
  assert.deepEqual((await call('post', payload)).body.feelings_allowed, [ID]);
});

test('a slow consent check does not hold back attendance marking', async () => {
  let release;
  const queried = [];
  const supabase = { from(table) { queried.push(table); throw new Error('stop here'); } };
  const { call } = makeServer({ supabase, feelingsAllowedFor: () => new Promise((r) => { release = r; }) });
  const answer = call('post', payload);
  await new Promise(setImmediate);
  assert.deepEqual(queried, ['students'], 'the database write started before the check finished');
  assert.equal((await call('get')).body.attendanceToday.length, 1, 'the live feed already has the child');
  release([]);
  assert.deepEqual((await answer).body.feelings_allowed, []);
});

test('GET /api/attendance never carries a feeling or engagement state', async () => {
  const { call } = makeServer({ feelingsAllowedFor: async () => [ID] });
  await call('post', payload);
  const { body } = await call('get');
  assert.equal(body.attendanceToday.length, 1);
  assert.doesNotMatch(JSON.stringify(body), /emotion|engagement|happy|attentive|feelings/i);
});
