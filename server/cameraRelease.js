// cameraRelease.js: after a camera program ends, its camera can keep
// releasing for minutes on Windows (the process can linger on the process
// list while it still holds the device), so the next camera start would hang
// or get no picture. This module watches the REAL process list for our
// camera programs and tells the rest of the server when the camera is truly
// free: the page gets the true sentence while it is still releasing, and a
// start asked during the wait runs by itself the moment the camera frees.
// Nothing here ends, starts or kills any process: the watch only reads the
// list. The logic is written to be unit-tested with fake lists and fake
// timers (list, setT, clearT, now are all injectable).

const { execFile } = require('child_process');

// The script names this server spawns as camera programs. The process query
// below matches every process whose command line holds one of them; the
// parser matches the same names again so a hand-made line cannot sneak in.
const CAMERA_SCRIPT_NAMES = ['face_recognition.py', 'enroll_capture_classroom.py', 'enroll_server.py', 'enroll_student.py'];

// Windows PowerShell command: one line per process, pid|name|commandline,
// for every process whose command line holds one of the camera script names.
// Run it through execFile('powershell', ['-NoProfile','-NonInteractive','-Command', QUERY]).
// The query's own shell matches too (the pattern text is in its own command
// line), so the parser must never count powershell.exe or pwsh.exe. A dead
// process can stay listed for minutes, so every match is confirmed alive
// with Get-Process -Id before it is printed: a camera program that already
// exited must never hold the watch.
const QUERY = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'face_recognition\\.py|enroll_capture_classroom\\.py|enroll_server\\.py|enroll_student\\.py' } | ForEach-Object { $p = $_; $live = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue; if ($live) { \"$($p.ProcessId)|$($p.Name)|$($p.CommandLine)\" } }";

// A counted line must name a camera script as a path or an argument: the
// character before the name is a space, a quote, a slash or a backslash,
// and the name is followed by a space, a quote or the end of the line. A
// name glued into a longer token (a search pattern like enroll_server.py|,
// a backup copy like face_recognition.py.bak, or a hit inside another
// word) is text that merely mentions the script: it is never a camera
// program.
function commandLineRunsCameraScript(commandLine) {
  return CAMERA_SCRIPT_NAMES.some((scriptName) => {
    let at = commandLine.indexOf(scriptName);
    while (at !== -1) {
      const before = at > 0 ? commandLine[at - 1] : '';
      const after = commandLine[at + scriptName.length] || '';
      const beforeOk = before === '' || before === ' ' || before === '"' ||
        before === "'" || before === '/' || before === '\\';
      const afterOk = after === '' || after === ' ' || after === '"' || after === "'";
      if (beforeOk && afterOk) return true;
      at = commandLine.indexOf(scriptName, at + 1);
    }
    return false;
  });
}

// Parse the query output above into the camera programs it counted. Every
// entry is { pid, name }: the command line is read only to decide the
// match and is never kept (it can hold a camera address with a password).
// Never matches the query's own shell (powershell.exe / pwsh.exe), the
// back end (node.exe), a line without the pid|name|commandline shape, or a
// command line that does not name one of the camera scripts as a path or
// an argument (see commandLineRunsCameraScript).
function parseCameraProcesses(stdout) {
  const text = String(stdout || '');
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const first = trimmed.indexOf('|');
    if (first === -1) continue;
    const second = trimmed.indexOf('|', first + 1);
    if (second === -1) continue;
    const pid = Number(trimmed.slice(0, first));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const name = trimmed.slice(first + 1, second).trim().toLowerCase();
    // The query's own shell carries the script names inside its own command
    // line (the pattern text itself): it is never a camera program. node.exe
    // is this back end (and the front end's dev server): it never runs a
    // camera script either.
    if (name === 'powershell.exe' || name === 'pwsh.exe' || name === 'node.exe') continue;
    const commandLine = trimmed.slice(second + 1).toLowerCase();
    if (!commandLineRunsCameraScript(commandLine)) continue;
    found.push({ pid, name });
  }
  return found;
}

// Same list, ids only: the shape the watch has always applied.
function parseCameraProcessIds(stdout) {
  return parseCameraProcesses(stdout).map((entry) => entry.pid);
}

// Ask Windows for the real process list, with each process's name. Resolves
// [] on non-Windows and on ANY error (PowerShell missing, timeout, output
// too big): the watch then reports free, so the system is never stuck on a
// watcher error.
function listCameraProgramsDetailed() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') { resolve([]); return; }
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', QUERY], {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    }, (err, stdout) => {
      if (err) { resolve([]); return; }
      resolve(parseCameraProcesses(stdout));
    });
  });
}

// The same list as ids (what the free/not-free logic needs).
function listCameraPrograms() {
  return listCameraProgramsDetailed().then((held) => held.map((entry) => entry.pid));
}

// Hard cap for the slow watch: past this the watch stops polling on its own
// (nobody watches forever). The watch stays not free, and a later check()
// (a Start click or any later end event) can still free it.
const HARD_LIMIT_MS = 20 * 60 * 1000;

// The watch. begin() starts polling after a camera program ended; check()
// makes one list call and updates the state; the watch ends free when the
// list comes back empty (armed actions run, waiters resolve). When the
// limit passes with a process still listed, the waiters resolve false, the
// message switches to the long sentence, and polling continues at
// slowIntervalMs, so an armed start still fires by itself when the camera
// frees. Past the hard cap (HARD_LIMIT_MS) polling stops on its own (the
// watch stays not free); a later check() (a Start click or any later end
// event) still applies a fresh list result and can free it.
function createCameraReleaseWatch(options = {}) {
  const {
    list = listCameraProgramsDetailed,
    // Optional standby probe (contract 2026-12-21): asked FIRST on every
    // check, before any process list call. Resolves "closed" (our own
    // standby child holds nothing: free at once), "open" / "opening" /
    // "closing" (the camera is held by our own child: not free), or null
    // (no live standby child to ask: fall through to the real list).
    askStandby = null,
    // Optional pid filter (contract 2026-12-21): a function returning the
    // ids the list must never count (our own standby child and its child
    // processes: alive by design, holding nothing while closed).
    excludePids = null,
    intervalMs = 2000,
    slowIntervalMs = 5000,
    limitMs = 120000,
    hardLimitMs = HARD_LIMIT_MS,
    setT = setTimeout,
    clearT = clearTimeout,
    now = Date.now,
  } = options;

  // The plain sentence the Camera page shows while the camera is still
  // releasing (startAiProcess refuses with this message on a 409). After the
  // limit the sentence names the waited minutes and the unplug advice.
  const RELEASE_MESSAGE = 'The camera is still releasing after the last stop. It frees itself within a few minutes; the camera program starts by itself when it is free.';
  const RELEASE_OVER_LIMIT_MESSAGE = (minutes) => `The camera is still releasing after the last stop (${minutes} minutes so far). It frees itself; the camera program starts by itself when it is free. If it stays like this, unplug the camera and plug it in again.`;

  let free = true;        // true until a watch proves otherwise (never started = free)
  let watching = false;   // a watch is polling the list
  let sinceMs = null;     // when the current wait began (null = never started)
  let overLimit = false;  // the limit passed while a process was still listed
  let waitedMs = 0;       // the wait so far; frozen when the watch ends
  let pollTimer = null;   // the next scheduled poll
  let inFlight = null;    // the one list call allowed at a time
  let gen = 0;            // bumped by reset(): stale list results are dropped
  let lastSeen = [];      // the latest list result (see state().lastSeen)
  const waiters = [];     // waitFree() resolvers
  const onFreeFns = [];   // one-shot actions for the moment the camera frees

  function state() {
    const waited = watching && sinceMs !== null ? Math.max(0, now() - sinceMs) : waitedMs;
    return { free, sinceMs, waitedMs: waited, overLimit, lastSeen };
  }

  function message() {
    if (free) return '';
    if (!overLimit) return RELEASE_MESSAGE;
    return RELEASE_OVER_LIMIT_MESSAGE(Math.floor(state().waitedMs / 60000));
  }

  function stopPolling() {
    if (pollTimer !== null) { clearT(pollTimer); pollTimer = null; }
  }

  function resolveWaiters(value) {
    const pending = waiters.splice(0, waiters.length);
    pending.forEach((resolve) => resolve(value));
  }

  function runOnFreeFns() {
    const fns = onFreeFns.splice(0, onFreeFns.length);
    fns.forEach((fn) => { try { fn(); } catch (_) { /* one broken action must not break the watch */ } });
  }

  function endFree() {
    free = true;
    watching = false;
    overLimit = false;
    waitedMs = sinceMs === null ? 0 : Math.max(0, now() - sinceMs);
    stopPolling();
    resolveWaiters(true);
    runOnFreeFns();
  }

  // The limit passed while a process is still listed: waiters resolve false
  // and the message switches, but the watch keeps watching (slowly), so an
  // armed start still fires by itself when the camera frees.
  function markOverLimit() {
    overLimit = true;
    resolveWaiters(false);
  }

  // The hard cap passed while a process is still listed: polling stops on
  // its own (nobody watches forever); the watch stays not free, and a later
  // check() (a Start click, an end event) still applies a fresh list result.
  function stopWatchingPastHardCap() {
    watching = false;
    waitedMs = sinceMs === null ? 0 : Math.max(0, now() - sinceMs);
    stopPolling();
  }

  function scheduleNextPoll() {
    if (!watching || pollTimer !== null) return;
    // The interval follows the state: fast while the wait is inside the
    // limit, slow after it. A fast timer armed before the switch simply
    // runs; the poll after it schedules at the slow interval, so no poll is
    // ever lost.
    const interval = overLimit ? slowIntervalMs : intervalMs;
    pollTimer = setT(() => {
      pollTimer = null;
      void check();
    }, interval);
  }

  // Apply one list result. A non-empty list keeps polling (fast before the
  // limit, slow after it, never past the hard cap); an empty list ends the
  // watch free. Overlapping callers share the same list call, so two list
  // calls never run at once. lastSeen keeps whatever the latest call saw.
  function apply(pids) {
    lastSeen = Array.isArray(pids) ? pids : [];
    if (Array.isArray(pids) && pids.length > 0) {
      free = false;
      if (sinceMs === null) return; // never begun: report not free, no watch runs
      const elapsed = Math.max(0, now() - sinceMs);
      if (!overLimit && elapsed >= limitMs) markOverLimit();
      if (elapsed >= hardLimitMs) { stopWatchingPastHardCap(); return; }
      scheduleNextPoll();
      return;
    }
    endFree();
  }

  // The standby child answered open/opening/closing: the camera is held by
  // our own child. Not free, and the watch keeps polling (the next check
  // asks again; a later "closed" ends it free). lastSeen stays untouched:
  // it keeps what the process list last saw, and no list ran here.
  function applyStandbyBusy() {
    free = false;
    if (sinceMs === null) return; // never begun: report not free, no watch runs
    const elapsed = Math.max(0, now() - sinceMs);
    if (!overLimit && elapsed >= limitMs) markOverLimit();
    if (elapsed >= hardLimitMs) { stopWatchingPastHardCap(); return; }
    scheduleNextPoll();
  }

  // The standby child's answer, never throwing: any error or odd value is
  // a null (the watch falls through to the process list).
  async function askStandbyAnswer() {
    if (!askStandby) return null;
    try {
      const answer = await askStandby();
      return typeof answer === 'string' ? answer : null;
    } catch (_) { return null; }
  }

  // The ids the list result must never count, never throwing: a broken
  // filter must not break the watch. Non-integer entries are dropped.
  async function excludedIds() {
    if (!excludePids) return [];
    try {
      const ids = await excludePids();
      return Array.isArray(ids) ? ids.filter((id) => Number.isInteger(id) && id > 0) : [];
    } catch (_) { return []; }
  }

  // One list call, the fresh answer, then the updated free flag. Before any
  // list call the injected askStandby is asked (contract 2026-12-21): a
  // "closed" answer frees the watch at once with NO list call at all;
  // open/opening/closing keep it not free with no list call; null (no live
  // standby child to ask) falls through to the real process list, whose
  // result then has the excludePids ids removed before it is applied.
  // Overlapping callers share the same call, so two list calls never run
  // at once.
  async function runOneListCall() {
    if (inFlight) return inFlight;
    const myGen = gen;
    inFlight = (async () => {
      try {
        const standbyAnswer = await askStandbyAnswer();
        if (myGen !== gen) return;
        if (standbyAnswer === 'closed') { apply([]); return; }
        if (standbyAnswer === 'open' || standbyAnswer === 'opening' || standbyAnswer === 'closing') {
          applyStandbyBusy();
          return;
        }
        const listed = await list();
        if (myGen !== gen) return;
        const exclude = await excludedIds();
        apply(Array.isArray(listed) && exclude.length > 0
          ? listed.filter((entry) => entry && !exclude.includes(entry.pid))
          : listed);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  // One list call, the fresh answer, then the updated free flag.
  async function check() {
    await runOneListCall();
    return free;
  }

  // Start a watch now. While one is already running this changes nothing:
  // sinceMs is kept and no second list call is started.
  function begin() {
    if (watching) return;
    watching = true;
    sinceMs = now();
    free = false; // not free until the first list call proves it
    overLimit = false;
    void check();
  }

  // Resolves true when free (at once when already free), false once the
  // limit passed while a process was still listed.
  function waitFree() {
    if (free) return Promise.resolve(true);
    if (overLimit) return Promise.resolve(false);
    return new Promise((resolve) => { waiters.push(resolve); });
  }

  // Run fn once when the watch ends free (at once when already free).
  function onFree(fn) {
    if (free) {
      try { fn(); } catch (_) { /* one broken action must not break the watch */ }
      return;
    }
    onFreeFns.push(fn);
  }

  // Back to free with no timers: everything pending is dropped (a waiter
  // resolves true because the state is free again; armed actions run once,
  // consistent with "at once when already free").
  function reset() {
    gen += 1;
    stopPolling();
    watching = false;
    free = true;
    sinceMs = null;
    overLimit = false;
    waitedMs = 0;
    lastSeen = [];
    resolveWaiters(true);
    runOnFreeFns();
  }

  return { state, message, begin, check, waitFree, onFree, reset };
}

module.exports = { parseCameraProcessIds, parseCameraProcesses, QUERY, listCameraPrograms, listCameraProgramsDetailed, createCameraReleaseWatch };
