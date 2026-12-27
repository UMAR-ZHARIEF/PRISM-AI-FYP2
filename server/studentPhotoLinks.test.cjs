// POST /api/student-photos/links: a teacher gets signed links only for students
// in their own classes, and a refused id looks exactly like an unknown one.
// server.js has no module.exports, so the handler is taken from the source
// text and run with fakes (attendanceFeelings.test.cjs pattern).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const start = serverJs.indexOf("app.post('/api/student-photos/links'");
const end = serverJs.indexOf('\n});', start);
assert.ok(start !== -1 && end !== -1, 'found the photo links route in server.js');
const source = serverJs.slice(start, end + '\n});'.length);

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEACHER = { id: uuid(901), role: 'teacher' };
const ADMIN = { id: uuid(902), role: 'admin' };
const OWN_CLASS = uuid(801);
const OTHER_CLASS = uuid(802);
const OWN = uuid(1);
const OWN_2 = uuid(2);
const OTHER = uuid(3);
const NO_CLASS = uuid(4);
const UNKNOWN = uuid(5);
const photo = (id) => `student-photos/${id}.jpg`;
const link = (id) => `https://signed.test/${photo(id)}`;
const STUDENTS = [[OWN, OWN_CLASS], [OWN_2, OWN_CLASS], [OTHER, OTHER_CLASS], [NO_CLASS, null]]
  .map(([id, class_section_id]) => ({ id, class_section_id, photo_url: photo(id) }));

async function post(actor, ids, {
  classIds = { data: [OWN_CLASS], error: null },
  sign = async (file) => ({ data: { signedUrl: `https://signed.test/${file}` }, error: null }),
} = {}) {
  const rpcCalls = [];
  const signedPaths = [];
  const supabase = {
    from(table) {
      assert.equal(table, 'students');
      return {
        select(columns) {
          const names = columns.split(',').map((c) => c.trim());
          return {
            in: async (column, wanted) => {
              assert.equal(column, 'id');
              const rows = STUDENTS.filter((s) => wanted.includes(s.id));
              return { data: rows.map((s) => Object.fromEntries(names.map((n) => [n, s[n]]))), error: null };
            },
          };
        },
      };
    },
    rpc: async (name, args) => { rpcCalls.push([name, args]); return classIds; },
    storage: {
      from(bucket) {
        assert.equal(bucket, 'student-photos');
        return {
          createSignedUrl: (file, seconds) => {
            assert.equal(seconds, 3600);
            signedPaths.push(file);
            return sign(file);
          },
        };
      },
    },
  };
  let guard;
  let handler;
  const app = { post: (_url, g, h) => { guard = g; handler = h; } };
  const requireStaff = () => {};
  new Function('app', 'supabase', 'requireStaff', 'console', source)(
    app, supabase, requireStaff, { log() {}, warn() {}, error() {} },
  );
  assert.equal(guard, requireStaff);
  const answer = { status: 200, body: null };
  const res = {
    status(code) { answer.status = code; return res; },
    json(body) { answer.body = body; return res; },
  };
  await handler({ actor, body: { ids } }, res);
  return { ...answer, rpcCalls, signedPaths };
}

test('a teacher gets a link for their own student only', async () => {
  const r = await post(TEACHER, [OWN, OTHER]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { links: { [OWN]: link(OWN) }, missing: [OTHER] });
  assert.deepEqual(r.signedPaths, [photo(OWN)], 'the other class is never signed');
  assert.deepEqual(r.rpcCalls, [['teacher_class_ids', { uid: TEACHER.id }]]);
});

test('an administrator gets every link without the class lookup', async () => {
  const r = await post(ADMIN, [OWN, OTHER, NO_CLASS]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    links: { [OWN]: link(OWN), [OTHER]: link(OTHER), [NO_CLASS]: link(NO_CLASS) },
    missing: [],
  });
  assert.deepEqual(r.rpcCalls, []);
});

test('a teacher with no classes gets no links', async () => {
  for (const data of [[], null]) {
    const r = await post(TEACHER, [OWN, OTHER, NO_CLASS], { classIds: { data, error: null } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { links: {}, missing: [OWN, OTHER, NO_CLASS] });
    assert.deepEqual(r.signedPaths, []);
  }
});

test('a student with no class is refused to a teacher, even if the class list holds a null', async () => {
  const r = await post(TEACHER, [NO_CLASS], { classIds: { data: [null, OWN_CLASS], error: null } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { links: {}, missing: [NO_CLASS] });
  assert.deepEqual(r.signedPaths, []);
});

test('a failed class lookup gives 500 and signs nothing', async () => {
  const r = await post(TEACHER, [OWN], { classIds: { data: null, error: { message: 'rpc down' } } });
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: 'Failed to resolve teacher classes' });
  assert.deepEqual(r.signedPaths, []);
});

test('an unknown id and a refused id get the same answer', async () => {
  const refused = await post(TEACHER, [OTHER]);
  const unknown = await post(TEACHER, [UNKNOWN]);
  assert.equal(refused.status, unknown.status);
  assert.deepEqual(refused.body, { links: {}, missing: [OTHER] });
  assert.deepEqual(unknown.body, { links: {}, missing: [UNKNOWN] });
  // In one request they keep the order they were asked in, so the order
  // does not tell them apart either.
  assert.deepEqual((await post(TEACHER, [OTHER, UNKNOWN])).body.missing, [OTHER, UNKNOWN]);
  assert.deepEqual((await post(TEACHER, [UNKNOWN, OTHER])).body.missing, [UNKNOWN, OTHER]);
});

test('more than 200 ids gives 400, exactly 200 is accepted', async () => {
  const many = Array.from({ length: 201 }, (_, i) => uuid(1000 + i));
  const r = await post(TEACHER, many);
  assert.equal(r.status, 400);
  assert.deepEqual(r.body, { error: 'At most 200 student ids per request' });
  assert.deepEqual(r.signedPaths, []);
  assert.equal((await post(TEACHER, many.slice(0, 200))).status, 200);
});

test('malformed ids are listed as missing and do not stop the good ones', async () => {
  const mixed = await post(TEACHER, ['not-an-id', 42, null, OWN]);
  assert.equal(mixed.status, 200);
  assert.deepEqual(mixed.body, { links: { [OWN]: link(OWN) }, missing: ['not-an-id', 42, null] });
  assert.deepEqual((await post(TEACHER, ['not-an-id'])).body, { links: {}, missing: ['not-an-id'] });
  assert.deepEqual((await post(TEACHER, 'not-a-list')).body, { links: {}, missing: [] });
});

test('one signing failure does not fail the batch', async () => {
  const failures = [
    async () => ({ data: null, error: { message: 'no such file' } }),
    async () => { throw new Error('storage down'); },
  ];
  for (const fail of failures) {
    const r = await post(TEACHER, [OWN, OWN_2], {
      sign: (file) => (file === photo(OWN)
        ? fail()
        : Promise.resolve({ data: { signedUrl: `https://signed.test/${file}` }, error: null })),
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { links: { [OWN_2]: link(OWN_2) }, missing: [OWN] });
  }
});
