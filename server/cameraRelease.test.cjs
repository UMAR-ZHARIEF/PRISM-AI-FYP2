// Tests for cameraRelease.js with fake process lists and fake timers (no
// camera, no real process query, no real child processes). The fake timer
// world is a simple queue the tests run by hand, so every poll and every
// limit passage is deterministic.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCameraProcessIds, parseCameraProcesses, createCameraReleaseWatch, QUERY } = require('./cameraRelease');

const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

// One shared clock and one timer queue, driven by hand: setT records the due
// time, runNext moves the clock to the earliest due time and runs that timer.
function fakeClock() {
  let nowMs = 1000;
  let nextId = 0;
  let created = 0;
  const queue = []; // { id, fn, at }
  const now = () => nowMs;
  const setT = (fn, ms = 0) => {
    created += 1;
    const id = ++nextId;
    queue.push({ id, fn, at: nowMs + (ms || 0) });
    return id;
  };
  const clearT = (id) => {
    const i = queue.findIndex((t) => t.id === id);
    if (i >= 0) queue.splice(i, 1);
  };
  const runNext = async () => {
    queue.sort((a, b) => a.at - b.at || a.id - b.id);
    const t = queue.shift();
    if (!t) return false;
    nowMs = Math.max(nowMs, t.at);
    t.fn();
    await flush();
    return true;
  };
  const pending = () => queue.length;
  // Due time of the earliest armed timer minus the current time: how far
  // away the next poll is (null when nothing is armed).
  const nextDelta = () => {
    if (queue.length === 0) return null;
    return Math.min(...queue.map((t) => t.at)) - nowMs;
  };
  return { now, setT, clearT, runNext, pending, nextDelta, created: () => created };
}

test('parseCameraProcessIds keeps our camera program and skips the query shell and an unrelated line', () => {
  const stdout = [
    '1234|python.exe|C:\\ai\\venv\\Scripts\\python.exe -u face_recognition.py --camera 0',
    '999|powershell.exe|powershell -NoProfile -NonInteractive -Command Get-CimInstance Win32_Process face_recognition.py enroll_server.py',
    '77|notepad.exe|C:\\Windows\\notepad.exe',
  ].join('\r\n');
  assert.deepEqual(parseCameraProcessIds(stdout), [1234]);
});

test('parseCameraProcessIds counts an enroll_student.py line of the query output (the CLI enrolment is a camera program too)', () => {
  const stdout = [
    '777|python.exe|C:\\ai\\venv\\Scripts\\python.exe -u enroll_student.py --camera 0 --overwrite',
    '888|powershell.exe|powershell -NoProfile -NonInteractive -Command Get-CimInstance Win32_Process enroll_student.py',
  ].join('\r\n');
  assert.deepEqual(parseCameraProcessIds(stdout), [777]);
});

test('parseCameraProcessIds ignores a bash.exe line that only mentions a script name inside a search pattern', () => {
  // A parallel worker's search commands: the script name is glued into the
  // pattern text (enroll_server.py|enroll_student.py, face_recognition.py$)
  // or into another word (my_face_recognition.py), so it is not a path or
  // an argument of a camera program. Seen 2026-12-21: an armed start was
  // refused while the camera was free because a search command was counted.
  const stdout = [
    '1234|bash.exe|bash -c "grep -E enroll_server.py|enroll_student.py .pi/express.log"',
    '1235|bash.exe|bash -c "grep -n face_recognition.py$ camera_feed.py"',
    '1236|bash.exe|bash -c "grep -rn my_face_recognition.py ."',
  ].join('\r\n');
  assert.deepEqual(parseCameraProcessIds(stdout), []);
});

test('parseCameraProcessIds counts a real camera program and never node.exe or a glued token', () => {
  const stdout = [
    '4136|python.exe|C:\\ai\\edge\\venv\\Scripts\\python.exe -u C:\\ai\\edge\\face_recognition.py --camera 0',
    '5000|node.exe|node server.js face_recognition.py',
    '5001|python.exe|py -c "print(\'face_recognition.py.bak\')"',
  ].join('\r\n');
  assert.deepEqual(parseCameraProcessIds(stdout), [4136]);
});

test('parseCameraProcesses returns pid and name only, never the command line', () => {
  const stdout = [
    '4136|Python.exe|C:\\ai\\edge\\venv\\Scripts\\python.exe -u C:\\ai\\edge\\face_recognition.py --camera 0',
    '999|powershell.exe|powershell -NoProfile -NonInteractive -Command Get-CimInstance Win32_Process face_recognition.py',
  ].join('\r\n');
  assert.deepEqual(parseCameraProcesses(stdout), [
    { pid: 4136, name: 'python.exe' },
  ]);
});

test('an empty list is free at once: waitFree resolves true and no timer is ever created', async () => {
  const clock = fakeClock();
  const watch = createCameraReleaseWatch({ list: async () => [], setT: clock.setT, clearT: clock.clearT, now: clock.now });
  let freed = 0;
  watch.begin();
  const freePromise = watch.waitFree();
  watch.onFree(() => { freed += 1; });
  assert.equal(await freePromise, true);
  await flush();
  assert.equal(watch.state().free, true);
  assert.equal(freed, 1);
  assert.equal(clock.created(), 0);
  assert.equal(clock.pending(), 0);
});

test('a listed process, then an empty list at the second poll: free after one poll, onFree ran exactly once', async () => {
  const clock = fakeClock();
  const lists = [[42], []];
  let calls = 0;
  const list = async () => { calls += 1; return lists.shift() ?? []; };
  const watch = createCameraReleaseWatch({ list, intervalMs: 2000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  let freed = 0;
  watch.begin();
  await flush();
  assert.equal(watch.state().free, false);
  assert.equal(calls, 1);
  // Inside the limit (no over-limit discovered yet) the short sentence is the truth.
  assert.equal(watch.message(), 'The camera is still releasing after the last stop. It frees itself within a few minutes; the camera program starts by itself when it is free.');
  watch.onFree(() => { freed += 1; });
  await clock.runNext(); // the scheduled second poll: the list is empty now
  assert.equal(calls, 2);
  assert.equal(watch.state().free, true);
  assert.equal(freed, 1);
  assert.equal(clock.pending(), 0);
  await clock.runNext(); // polling stopped: no further list calls
  assert.equal(calls, 2);
});

test('past the limit: waitFree resolves false, overLimit true, and polling continues at the slow interval', async () => {
  const clock = fakeClock();
  let calls = 0;
  const list = async () => { calls += 1; return [7]; };
  const watch = createCameraReleaseWatch({ list, intervalMs: 5000, slowIntervalMs: 12000, limitMs: 65000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  let freed = 0;
  watch.begin();
  await flush();
  watch.onFree(() => { freed += 1; });
  const freePromise = watch.waitFree();
  // Poll (fast at first) until the limit is discovered.
  let polls = 0;
  while (clock.pending() > 0 && !watch.state().overLimit && polls < 100) { await clock.runNext(); polls += 1; }
  assert.equal(await freePromise, false);
  assert.equal(watch.state().free, false);
  assert.equal(watch.state().overLimit, true);
  assert.ok(watch.state().waitedMs >= 65000);
  assert.equal(clock.pending(), 1); // the watch keeps watching past the limit
  assert.equal(clock.nextDelta(), 12000); // the next poll is at the slow interval
  assert.equal(watch.message(), 'The camera is still releasing after the last stop (1 minutes so far). It frees itself; the camera program starts by itself when it is free. If it stays like this, unplug the camera and plug it in again.');
  // One more slow poll with the process still listed: the watch keeps going.
  const callsAtLimit = calls;
  await clock.runNext();
  assert.equal(calls, callsAtLimit + 1);
  assert.equal(clock.pending(), 1);
  assert.equal(freed, 0); // armed actions wait for a camera that is truly free
});

test('listed past the limit, then an empty list at a later slow poll: onFree ran exactly once and the watch is free', async () => {
  const clock = fakeClock();
  let empty = false;
  const list = async () => (empty ? [] : [7]);
  const watch = createCameraReleaseWatch({ list, intervalMs: 1000, slowIntervalMs: 2000, limitMs: 3000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  let freed = 0;
  watch.begin();
  await flush();
  watch.onFree(() => { freed += 1; });
  let polls = 0;
  while (clock.pending() > 0 && !watch.state().overLimit && polls < 100) { await clock.runNext(); polls += 1; }
  assert.equal(watch.state().overLimit, true);
  assert.equal(freed, 0); // not free yet: no armed action ran
  empty = true;
  await clock.runNext(); // the next slow poll finds the list empty
  assert.equal(watch.state().free, true);
  assert.equal(freed, 1);
  assert.equal(clock.pending(), 0);
  assert.equal(watch.message(), '');
  await clock.runNext(); // nothing left to run
  assert.equal(freed, 1); // still exactly once
});

test('past the hard cap polling stops by itself, but a later check() with an empty list still frees the watch', async () => {
  const clock = fakeClock();
  let empty = false;
  const list = async () => (empty ? [] : [7]);
  const watch = createCameraReleaseWatch({ list, intervalMs: 1000, slowIntervalMs: 1000, limitMs: 2000, hardLimitMs: 6000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  let freed = 0;
  watch.begin();
  await flush();
  watch.onFree(() => { freed += 1; });
  let polls = 0;
  while (clock.pending() > 0 && polls < 100) { await clock.runNext(); polls += 1; }
  assert.equal(clock.pending(), 0); // the hard cap stopped the polling by itself
  assert.equal(watch.state().free, false);
  assert.equal(watch.state().overLimit, true);
  assert.ok(watch.state().waitedMs >= 6000);
  assert.equal(freed, 0);
  empty = true;
  assert.equal(await watch.check(), true); // a later check() applies a fresh list result
  await flush();
  assert.equal(watch.state().free, true);
  assert.equal(freed, 1);
  assert.equal(clock.pending(), 0);
});

test('begin() while already watching does not reset sinceMs and starts no extra list call', async () => {
  const clock = fakeClock();
  let calls = 0;
  const list = async () => { calls += 1; return [42]; };
  const watch = createCameraReleaseWatch({ list, intervalMs: 2000, limitMs: 60000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  watch.begin();
  await flush();
  const since = watch.state().sinceMs;
  await clock.runNext(); // one scheduled poll
  assert.equal(calls, 2);
  watch.begin(); // again, while the watch is running
  await flush();
  assert.equal(watch.state().sinceMs, since);
  assert.equal(calls, 2);
  assert.equal(clock.pending(), 1); // the poll loop continues untouched
});

test('reset() clears timers and returns the watch to free', async () => {
  const clock = fakeClock();
  const watch = createCameraReleaseWatch({ list: async () => [42], intervalMs: 2000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  watch.begin();
  await flush();
  assert.equal(clock.pending(), 1);
  watch.reset();
  assert.equal(clock.pending(), 0);
  assert.equal(watch.state().free, true);
  assert.equal(watch.state().sinceMs, null);
  assert.equal(watch.message(), '');
  assert.equal(await watch.waitFree(), true);
});

test('state().lastSeen keeps the latest detailed list the watch saw', async () => {
  const clock = fakeClock();
  const lists = [[{ pid: 42, name: 'python.exe' }], []];
  const list = async () => lists.shift() ?? [];
  const watch = createCameraReleaseWatch({ list, intervalMs: 2000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  watch.begin();
  await flush();
  assert.equal(watch.state().free, false);
  assert.deepEqual(watch.state().lastSeen, [{ pid: 42, name: 'python.exe' }]);
  await clock.runNext(); // the empty poll ends the watch free
  assert.equal(watch.state().free, true);
  assert.deepEqual(watch.state().lastSeen, []);
});

test('reset() clears lastSeen with the rest of the state', async () => {
  const clock = fakeClock();
  const watch = createCameraReleaseWatch({ list: async () => [{ pid: 7, name: 'python.exe' }], intervalMs: 2000, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  watch.begin();
  await flush();
  assert.deepEqual(watch.state().lastSeen, [{ pid: 7, name: 'python.exe' }]);
  watch.reset();
  assert.deepEqual(watch.state().lastSeen, []);
});

test('two checks started together share one list call (the watch never overlaps two list calls)', async () => {
  const clock = fakeClock();
  let calls = 0;
  const list = async () => { calls += 1; await new Promise((r) => setImmediate(r)); return []; };
  const watch = createCameraReleaseWatch({ list, setT: clock.setT, clearT: clock.clearT, now: clock.now });
  watch.begin();
  const free = await watch.check(); // second caller joins the in-flight call
  await flush();
  assert.equal(free, true);
  assert.equal(calls, 1);
});

test('QUERY asks Win32_Process for the four camera script names and confirms every match is alive', () => {
  assert.ok(QUERY.includes('Get-CimInstance Win32_Process'));
  assert.ok(QUERY.includes('Where-Object'));
  // The dots are regex-escaped in the query itself (face_recognition\.py).
  for (const name of ['face_recognition\\.py', 'enroll_capture_classroom\\.py', 'enroll_server\\.py', 'enroll_student\\.py']) {
    assert.ok(QUERY.includes(name));
  }
  // A dead process can stay listed for minutes: every match is confirmed
  // with Get-Process -Id before it is printed, so an exited camera program
  // can never hold the watch.
  assert.ok(QUERY.includes('Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue'));
  assert.ok(QUERY.includes('if ($live)'));
});

// Standby interplay (contract 2026-12-21): the watch asks our own standby
// child before any process list call, and the list result must never count
// our own standby child (alive by design, holding nothing while closed).

test('askStandby answering closed frees the watch at once without any list call', async () => {
  const clock = fakeClock();
  let listCalls = 0;
  const list = async () => { listCalls += 1; return [42]; };
  const watch = createCameraReleaseWatch({
    list,
    askStandby: async () => 'closed',
    setT: clock.setT,
    clearT: clock.clearT,
    now: clock.now,
  });
  let freed = 0;
  watch.begin();
  const freePromise = watch.waitFree();
  watch.onFree(() => { freed += 1; });
  assert.equal(await freePromise, true);
  await flush();
  assert.equal(watch.state().free, true);
  assert.equal(freed, 1);
  assert.equal(listCalls, 0); // the process list was never asked
  assert.equal(clock.pending(), 0); // nothing left to poll
  assert.deepEqual(watch.state().lastSeen, []);
});

test('askStandby answering open keeps the watch not free without a list call, and a later closed frees it', async () => {
  const clock = fakeClock();
  let listCalls = 0;
  const list = async () => { listCalls += 1; return []; };
  let standbyAnswer = 'open';
  const watch = createCameraReleaseWatch({
    list,
    intervalMs: 2000,
    askStandby: async () => standbyAnswer,
    setT: clock.setT,
    clearT: clock.clearT,
    now: clock.now,
  });
  let freed = 0;
  watch.begin();
  await flush();
  assert.equal(watch.state().free, false);
  assert.equal(listCalls, 0);
  watch.onFree(() => { freed += 1; });
  assert.equal(clock.pending(), 1); // the watch keeps asking the standby child
  await clock.runNext(); // the next poll: still open
  assert.equal(watch.state().free, false);
  assert.equal(freed, 0);
  assert.equal(listCalls, 0);
  standbyAnswer = 'closed';
  await clock.runNext(); // the next poll: closed frees the watch at once
  assert.equal(watch.state().free, true);
  assert.equal(freed, 1);
  assert.equal(listCalls, 0);
  assert.equal(clock.pending(), 0);
});

test('askStandby answering null falls through to the real process list', async () => {
  const clock = fakeClock();
  let listCalls = 0;
  const list = async () => { listCalls += 1; return [42]; };
  const watch = createCameraReleaseWatch({
    list,
    intervalMs: 2000,
    askStandby: async () => null, // no live standby child to ask
    setT: clock.setT,
    clearT: clock.clearT,
    now: clock.now,
  });
  watch.begin();
  await flush();
  assert.equal(listCalls, 1); // the list decided
  assert.equal(watch.state().free, false);
  assert.deepEqual(watch.state().lastSeen, [42]);
  assert.equal(clock.pending(), 1); // the watch keeps polling the list
});

test('excludePids removes our own standby child from a list result, and an all-excluded list frees the watch', async () => {
  const clock = fakeClock();
  const list = async () => [{ pid: 42, name: 'python.exe' }, { pid: 7, name: 'python.exe' }];
  const watch = createCameraReleaseWatch({
    list,
    intervalMs: 2000,
    excludePids: () => [42], // our own standby child's launcher pid
    setT: clock.setT,
    clearT: clock.clearT,
    now: clock.now,
  });
  let freed = 0;
  watch.begin();
  await flush();
  watch.onFree(() => { freed += 1; });
  assert.equal(watch.state().free, false); // 7 still holds the camera
  assert.deepEqual(watch.state().lastSeen, [{ pid: 7, name: 'python.exe' }]); // 42 was excluded
  assert.equal(freed, 0);
});

test('excludePids excluding every listed pid frees the watch (our standby child holds nothing while closed)', async () => {
  const clock = fakeClock();
  const list = async () => [{ pid: 42, name: 'python.exe' }];
  const watch = createCameraReleaseWatch({
    list,
    intervalMs: 2000,
    excludePids: () => [42],
    setT: clock.setT,
    clearT: clock.clearT,
    now: clock.now,
  });
  let freed = 0;
  watch.onFree(() => { freed += 1; });
  watch.begin();
  await flush();
  assert.equal(watch.state().free, true);
  assert.equal(freed, 1);
  assert.deepEqual(watch.state().lastSeen, []);
  assert.equal(clock.pending(), 0);
});
