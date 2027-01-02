/**
 * PRISM-AI Backend API Server
 *
 * This Express.js server acts as the bridge between:
 *   - Python Edge AI (face_recognition.py) → sends POST with recognized students
 *   - React Dashboard (frontend) → fetches GET for live attendance data
 *
 * In addition to the in-memory live-feed used by the Dashboard, every fresh
 * detection is also persisted (fire-and-forget) to Supabase's
 * `attendance_records` table when SUPABASE_URL + SUPABASE_SECRET_KEY are set.
 *
 * Test branch runs on: http://localhost:3002
 */

// Load .env if present (optional — env vars from the shell still work too)
try { require('dotenv').config(); } catch (_) { /* dotenv not installed — ignore */ }

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const { spawn, exec, execSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { probeMjpegStream } = require('./streamReadiness');
const feelingConsent = require('./feelingConsent');
const { isEnrollSessionStale, ENROLL_SESSION_IDLE_MS, captureSilenceError } = require('./enrollSessionState');
// The enrolment stream's short-lived pass-key: sign (ticket route) and
// verify (stream route), same secret and algorithm as /api/camera-ticket.
const enrollStream = require('./enrollStream');
const { createCameraReleaseWatch, listCameraProgramsDetailed } = require('./cameraRelease');
const { createStandbyState } = require('./standbyState');

// Millisecond clock stamp for the start-path logs (measurement round W25,
// 2026-12-21): the click-to-first-picture path can only be measured when the
// back end's own lines carry HH:MM:SS.mmm, so every stamp below goes through
// this one helper (one spelling, one format, local time).
function aiStamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

const app = express();
const PORT = Number(process.env.PORT) || 3001;

// Camera source passed as --camera to both the recognition script and the
// enrollment script. One value per start for both so enrolment and
// recognition always open the same camera. May be a device index ('0') or an
// RTSP URL that carries credentials — never log it raw; use maskCameraSource().
// The camera choice is read afresh on every camera start (not once at boot), so
// switching between a USB webcam index and an RTSP address needs no restart:
// edit the CAMERA_INDEX line in server/.env, then Stop AI and Start AI.
// The last CAMERA_INDEX line in server/.env wins; without one, the value from
// the real environment is used; without that, camera 0.
function cameraSource() {
  try {
    const envPath = path.join(__dirname, '.env');
    const parsed = require('dotenv').parse(fs.readFileSync(envPath, 'utf8'));
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('CAMERA_INDEX='));
    if (lines.length) return lines[lines.length - 1].slice('CAMERA_INDEX='.length).trim() || parsed.CAMERA_INDEX || process.env.CAMERA_INDEX || '0';
  } catch { /* no readable .env: fall through */ }
  return process.env.CAMERA_INDEX || '0';
}

// Middleware
// CORS must stay above every route: Express runs middleware in registration
// order, so a route registered above cors() would answer without the header.
app.use(cors());

// ── Camera picker routes (the camera is chosen on the Camera page) ───────
// These two routes sit above the global express.json() below, so they parse
// their own JSON body first (body-parser skips a request once the stream has
// been read; same pattern as the enrollment frame route below).
app.use('/api/camera', express.json());

const cameraPick = require('./cameraPick');
// The connected-camera list is cached for 10 s so the Camera page's polling
// does not spawn a PowerShell child on every poll.
let connectedCamerasCache = { at: 0, list: [] };
async function connectedCamerasCached() {
  if (Date.now() - connectedCamerasCache.at >= 10000) {
    connectedCamerasCache = { at: Date.now(), list: await cameraPick.listConnectedCameras() };
  }
  return connectedCamerasCache.list;
}

// Read the camera choice: the masked current value (never a raw password),
// the webcam number when the current value is one, the connected camera
// list, and whether this actor may edit (teachers only; the camera page is
// a teacher feature, and the middleware above attaches req.actor with the
// actor's role).
app.get('/api/camera', requireTeacher, async (req, res) => {
  try {
    const current = String(cameraSource()).trim();
    res.json({
      current: cameraPick.describeCameraValue(current),
      index: /^\d+$/.test(current) ? parseInt(current, 10) : null,
      connected: await connectedCamerasCached(),
      canEdit: req.actor.role === 'teacher',
    });
  } catch (e) {
    console.error('[camera] read failed:', e.message);
    res.status(500).json({ error: 'The camera setting could not be read.' });
  }
});

// Choose the camera: teachers only. The .env text is rewritten through
// cameraPick.replaceCameraLine (other lines stay byte for byte) and the audit
// row logs only the masked label, never the raw value.
app.put('/api/camera', requireTeacher, async (req, res) => {
  try {
    const value = typeof req.body?.value === 'string' ? req.body.value.trim() : '';
    if (!cameraPick.isValidCameraValue(value)) {
      return res.status(400).json({ error: 'Enter a camera number or a camera stream address (rtsp:// or http://).' });
    }
    // One reader of the camera at a time: a camera actually running, a
    // standby child whose camera is open or opening right now (asked live,
    // since the "[STANDBY] camera open" line can lag the real open), or an
    // active classroom capture blocks the change. A standby child waiting
    // with the camera closed holds nothing (contract 2026-12-21): the change
    // is allowed, and the child is ended below so the next Start reads the
    // new camera.
    const cameraBusy = aiCameraRunning(aiProcess)
      || classroomCaptureActive()
      || (await standbyCameraBusyLive());
    if (cameraBusy) {
      return res.status(409).json({ error: 'Stop the camera program first, then choose another camera.' });
    }
    const envPath = path.join(__dirname, '.env');
    fs.writeFileSync(envPath, cameraPick.replaceCameraLine(fs.readFileSync(envPath, 'utf8'), value), 'utf8');
    logAudit(req.actor.id, 'camera.source', null, { camera: cameraPick.describeCameraValue(value) });
    // A standby child keeps the old camera source in memory (it was spawned
    // with the old --camera value): end it with a full exit, the same path
    // POST /api/ai/restart uses, so the next Start spawns a fresh program
    // that reads the new camera from .env. The child is not running the
    // camera here (the guard above proved it), so the exit is quick.
    if (aiProcess && aiProcess.exitCode === null && standbyState.standby) {
      const ended = await stopAiProcessAndWait({ fullExit: true });
      if (ended || !(aiProcess && aiProcess.exitCode === null)) {
        console.log('[camera] saved; the ready camera program was ended so the next Start uses the new camera');
      } else {
        console.warn('[camera] saved; the ready camera program did not end: use Restart AI so the next Start uses the new camera');
      }
    }
    return res.json({ current: cameraPick.describeCameraValue(value) });
  } catch (e) {
    // Never print the .env content or the raw value here: it can carry a password.
    console.error('[camera] save failed:', e.message);
    return res.status(500).json({ error: 'The camera setting could not be saved.' });
  }
});

// Hide RTSP credentials: mask everything between '://' and the LAST '@'
// (passwords may themselves contain '@').
function maskCameraSource(source) {
  const s = String(source);
  const schemeEnd = s.indexOf('://');
  const at = s.lastIndexOf('@');
  if (schemeEnd === -1 || at <= schemeEnd) return s;
  return `${s.slice(0, schemeEnd + 3)}***${s.slice(at)}`;
}

// Label for the enrollment page: Node twin of camera_source.describe_source.
// A digit source is "camera N"; an address keeps its scheme but hides the
// credentials, so the label never shows a password.
function describeCameraSource(source) {
  const s = String(source).trim();
  if (/^\d+$/.test(s)) return `camera ${parseInt(s, 10)}`;
  return maskCameraSource(s);
}

// Browser-enrollment frames (Phase 1) arrive as base64 JPEG data URLs, which
// easily pass the default 100 KB JSON body cap, so this one route gets its
// own larger limit. It must be registered above the global parser: whichever
// parser consumes the stream first wins, and body-parser skips a request
// once the stream has been read.
app.use('/api/ai/enroll/frame', express.json({ limit: '10mb' }));
// This device's camera frames arrive the same way (base64 JPEG in JSON), so
// this route gets the same larger limit above the global parser.
app.use('/api/ai/device/frame', express.json({ limit: '10mb' }));
app.use(express.json());

// ── Supabase Client ──────────────────────────────────────────────────────────
// Optional. If env vars are missing, persistence is disabled but the in-memory
// dashboard polling still works as before.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY;

let supabase = null;
if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
  supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
  console.log('[Supabase] Persistence enabled.');
} else {
  console.warn('[Supabase] DISABLED — missing SUPABASE_URL or SUPABASE_SECRET_KEY env. Detections will be in-memory only.');
}

// Attendance notices to parents (server/attendance-notices.js): share the
// service-role client above; without Supabase the run returns a guarded
// error result and the scheduler below stays idle.
const attendanceNotices = require('./attendance-notices');
attendanceNotices.init(supabase);

// Feeling-reading consent gate (decision A2, server/feelingConsent.js):
// share the service-role client above; without Supabase every lookup
// returns an error and the engagement gate below stays closed.
feelingConsent.init(supabase);

// This device's camera receiver (server/deviceStream.js): takes the Camera
// page's browser frames and serves the newest JPEG as MJPEG for the
// recognition child. The internal server starts lazily on first use; the
// session-end callback stays empty because the silence watch already ends
// the session and its readers by itself.
const deviceStream = require('./deviceStream');
deviceStream.init({ onSessionEnd: () => {} });

// ── App Settings (cached) ────────────────────────────────────────────────────
// Single editable row (id=1) managed by the Admin Panel (migration 0005). Read
// through the service-role client and cached for 60s so the per-detection
// late check and AI spawns don't hammer the DB. Any failure (Supabase off,
// table missing, row not seeded) fails safe to the defaults the migration
// seeds.
const SETTINGS_DEFAULTS = Object.freeze({
  school_name: 'PRISM-AI Primary School',
  late_cutoff: '08:00',
  det_size: 320,
  match_threshold: 0.50,
  // Classroom label the Python edge stamps on outgoing detections
  // (migration 0012). Default keeps the label the payload hardcoded
  // before it became configurable, so existing data stays continuous.
  classroom_label: 'CLASS_1A',
  // Crash auto-restart admin toggle (migration 0010). Default ON per user
  // decision 2026-10-21: a crashed recognizer respawns by itself unless an
  // admin turns it off here.
  autorestart_ai: true,
});
const SETTINGS_TTL_MS = 60 * 1000;
const settingsCache = { values: { ...SETTINGS_DEFAULTS }, fetchedAt: 0 };

async function getAppSettings() {
  if (!supabase || Date.now() - settingsCache.fetchedAt < SETTINGS_TTL_MS) {
    return settingsCache.values;
  }
  try {
    const { data, error } = await supabase
      .from('app_settings')
      .select('school_name, late_cutoff, det_size, match_threshold, autorestart_ai, classroom_label')
      .eq('id', 1)
      .maybeSingle();
    if (error) throw error;
    if (data) {
      settingsCache.values = {
        school_name: data.school_name ?? SETTINGS_DEFAULTS.school_name,
        late_cutoff: data.late_cutoff ?? SETTINGS_DEFAULTS.late_cutoff,
        det_size: data.det_size ?? SETTINGS_DEFAULTS.det_size,
        match_threshold: data.match_threshold ?? SETTINGS_DEFAULTS.match_threshold,
        classroom_label: data.classroom_label ?? SETTINGS_DEFAULTS.classroom_label,
        autorestart_ai: data.autorestart_ai ?? SETTINGS_DEFAULTS.autorestart_ai,
      };
    }
  } catch (e) {
    console.warn('[settings] app_settings read failed — keeping defaults:', e.message);
  }
  // Bump the timestamp even on failure or a missing row: retry at most once
  // per TTL, not once per detection batch.
  settingsCache.fetchedAt = Date.now();
  return settingsCache.values;
}

// ── Date Helpers ─────────────────────────────────────────────────────────────

// YYYY-MM-DD in LOCAL time (toISOString would give the UTC date — wrong before 8 AM MYT)
function localDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// A real calendar date in YYYY-MM-DD form, or null. The regex alone lets
// 2026-02-31 through; the round-trip through Date rejects it.
function isValidDateStr(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = new Date(`${str}T00:00:00`);
  return !Number.isNaN(d.getTime()) && localDateStr(d) === str;
}

// Fetch every row of a PostgREST select, past the default 1000-row cap,
// by paging with .range(). buildQuery must return a fresh query each call
// and order by a unique column so pages neither overlap nor skip rows.
const SELECT_PAGE_SIZE = 1000;
async function selectAllRows(buildQuery) {
  const rows = [];
  for (let from = 0; ; from += SELECT_PAGE_SIZE) {
    const { data, error } = await buildQuery().range(from, from + SELECT_PAGE_SIZE - 1);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < SELECT_PAGE_SIZE) return { data: rows, error: null };
  }
}

// ── In-Memory Data Store ─────────────────────────────────────────────────────
// This stores all live data from the AI. In production, use a database.

// attendanceToday is the only live list left: the Dashboard's panels are
// Supabase-backed and Camera.jsx reads just this one (P6 dead-data sweep).
let liveData = {
  attendanceToday: [],    // Today's attendance records
  lastUpdate: null,       // Timestamp of last AI update
  aiStatus: 'offline',    // 'online' or 'offline'
  studentsTracked: 0,     // Students detected since the current AI run began
};

// A new AI run starts with blank AI Status numbers: the health answer reads
// lastUpdate and studentsTracked, and until the new run's first detection
// POSTs they would otherwise still describe the earlier run (defect
// 2027-01-02: the card showed the old count and detection time during
// startup). attendanceToday itself is kept, because GET /api/attendance
// serves it as today's detected-students list.
function resetRunHealth() {
  liveData.studentsTracked = 0;
  liveData.lastUpdate = null;
}

// Track which students have been marked present today (prevent duplicates)
const presentToday = new Set();

// Identity key for one detection. UUID-linked enrollments (#18) are keyed on
// the Supabase student id so two children who share a name are tracked
// separately; legacy name-only entries fall back to the normalised name.
function detectionKey(det) {
  const uuid = String(det.student_uuid || '').trim();
  if (uuid) return `uuid:${uuid}`;
  return `name:${String(det.student_name || '').trim().toLowerCase()}`;
}

// The local calendar day the in-memory store currently reflects. Without a
// rollover, a server left running past midnight still has yesterday's names
// in presentToday, so every day-2 detection gets skipped as a "duplicate".
let currentDay = localDateStr(new Date());

// Request-driven daily reset — called from the AI POST handler and from
// /api/health (the dashboard polls health every 5s, so this fires within
// seconds of midnight even when the camera is off). Deliberately leaves
// aiStatus/lastUpdate untouched — they describe the AI link, not the day.
function resetIfNewDay() {
  const today = localDateStr(new Date());
  if (today === currentDay) return;
  presentToday.clear();
  liveData.attendanceToday = [];
  currentDay = today;
  console.log(`[RESET] New day ${today} — cleared in-memory attendance`);
}

// ── AI Child Process State ───────────────────────────────────────────────────
// Tracks the Python face_recognition.py subprocess that admins can spawn /
// kill via /api/ai/start and /api/ai/stop. Separate from `aiStatus` in
// liveData (which only reflects whether Python has POSTed recently).
let aiProcess = null;
// The resolved --camera argument the current child was spawned with (a digit,
// a stream address, or the device receiver's internal MJPEG address for the
// browser camera). Kept beside aiProcess so startAiProcess can compare a
// waiting standby child against today's camera choice: asking a child that
// was spawned for another camera to open would show the old camera. Cleared
// when the child is gone (exit and spawn-error handlers).
let aiCameraArg = null;
let aiStartedAt = null;
let aiLastExitCode = null;
let aiLastExitAt = null;
let aiLastError = null;
// The camera program's own sentence for why it ended, taken from a stdout or
// stderr line starting with "[CAMERA_ERROR] " (everything after the tag).
// Kept beside aiLastError so the exit handler can put the real cause on the
// page; cleared wherever aiLastError is cleared on a start.
let aiCameraError = null;
// Camera-error retry state: how many of the bounded retries the current run
// has used (reset on a user start, on the enrolment come-back and whenever
// the program reports online), and the handle to the pending retry timer
// (cleared by cancelPendingAutoRestart beside the crash auto-restart timer).
let aiCameraRetries = 0;
let aiCameraRetryTimer = null;
// The retry-cycle truth the page polls (defect D7, walk 2026-12-22): true
// from the moment a retry is scheduled until the cycle really ends (the
// camera opens, the retries are used up, or a stop/force-kill/start cancels
// the pending retry). GET /api/ai/process reports it as cameraRetrying so
// the Camera page keeps the opening state and its Stop button for the whole
// cycle instead of flipping back to the idle sentence after 15 s.
let aiCameraRetrying = false;
// The camera program announces its own end with a "[CAMERA_ERROR] " line but
// can linger on the process list for minutes (a thread stuck in the camera
// driver, seen 2026-12-21). This timer ends its process tree when it has not
// left CAMERA_END_WAIT_MS after the announcement, and aiCameraEndForced marks
// the exit as that forced end, so the exit still counts as a camera error and
// the bounded retries run. The timer is cleared by cancelPendingAutoRestart
// beside the other timers; the flag is reset on every start.
let aiCameraEndTimer = null;
let aiCameraEndForced = false;

// Standby camera program (contract 2026-12-21): a child spawned with
// PRISM_STANDBY=1 loads its models once, then waits with the camera closed;
// Start AI and Stop AI only open and close the camera. The flags and the
// owed-start bookkeeping live in standbyState.js (requireable, node-tested):
// standbyState.standby is set by the child's first "[STANDBY] " line (the
// program said it is a standby program) and cleared when that child exits
// or a fresh one spawns. standbyState.cameraOpen follows the "[STANDBY]
// camera open" and "[STANDBY] camera closed" / "ready" / "silent" lines.
// aiStandbyChildPids caches the child process ids under the child's own pid
// (usually none with the one-process start; the pyvenv.cfg fallback launcher
// spawns the interpreter), so the release watch can exclude the whole
// standby child from the real process list.
const standbyState = createStandbyState();
let aiStandbyChildPids = [];
// A start owed to the current child (live walk 2026-12-21): a fresh spawn
// answers its caller at once, but a standby child only OPENS its camera on
// a /camera/start ask, and a fresh spawn cannot ask while the child is
// still loading its models. When the spawn came from a user start or
// restart (req), the enrolment come-back or a camera retry (opts.oweStart),
// the back end owes this child its camera start and asks by itself when the
// "[STANDBY] ready" line arrives; the user must never press Start twice.
// A crash auto-restart spawn owes nothing (nobody asked for a running
// camera: the child may have crashed in standby after an operator stop).
// Set on every spawn, consumed exactly once on the ready line, cleared in
// the exit handler. The flag and those three moments live in standbyState.js
// (standbyState.startOwed), so node tests can pin them.
// True only when the child is alive AND its camera is actually running. A
// standby child is alive BY DESIGN while it waits with the camera closed, so
// "child alive" alone is no longer "camera running": every decision that
// refuses or defers because the camera is busy must ask this instead
// (contract 2026-12-21). An old program without standby lines behaves as
// before (alive = running).
function aiCameraRunning(child) {
  if (!child || child.exitCode !== null) return false;
  return !(standbyState.standby && !standbyState.cameraOpen);
}

// One release watch for the whole server (see cameraRelease.js): after a
// camera program ends it watches the REAL process list until the camera is
// truly free, the page reports the truth while the camera is still
// releasing, and a start asked during the wait runs by itself the moment
// the camera frees. Nobody ends or starts anything by hand here. Every
// list result is logged in one line, so a refused start can always be
// traced to what the list actually saw (pid + process name only: never a
// command line, which can hold a camera address with a password).
const cameraRelease = createCameraReleaseWatch({
  list: () => listCameraProgramsDetailed().then((held) => {
    if (held.length > 0) {
      console.log(`[AI] camera still held by: ${held.map((p) => `${p.pid} ${p.name}`).join(', ')}`);
    } else {
      console.log('[AI] camera free (the list is empty)');
    }
    return held;
  }),
  // Standby interplay (contract 2026-12-21): before any process list call,
  // ask OUR own standby child; a closed answer frees the camera without the
  // list, and the list itself must never count our own standby child (alive
  // by design, holding nothing while closed).
  askStandby: askStandbyChildCamera,
  excludePids: () => {
    const child = aiProcess;
    if (!child || child.exitCode !== null || !standbyState.standby || standbyState.cameraOpen) return [];
    return [child.pid, ...aiStandbyChildPids];
  },
});
// A start refused while the camera is still releasing: remembered once, so
// exactly ONE automatic start follows when the camera frees and a second
// refused start never stacks a second one.
let pendingCameraStart = null;

// gpu_check.py refuses to run on machines without CUDA/DirectML: it prints a
// GPU_REQUIRED marker line to stderr and exits with code 3 — no CPU fallback.
// Map either signal to the user-facing message shown on the Camera page
// (must stay in sync with gpu_check.GPU_REQUIRED_MSG).
const AI_EXIT_GPU_REQUIRED = 3;
const GPU_REQUIRED_MSG = 'Incompatible hardware — GPU required';
// The camera program ends with code 5 after printing a "[CAMERA_ERROR] <sentence>"
// line when it cannot open the camera (a busy moment, a dead stream address,
// a camera held by another reader). The walk showed the camera giving no
// picture at one moment and working minutes later, so this exit retries BY
// ITSELF a bounded number of times first; when the retries are used up, the
// program's own sentence is what the page shows.
const AI_EXIT_CAMERA = 5;
// Camera-error retry budget: at most 2 retries (3 tries in all), each one
// AI_CAMERA_RETRY_MS after the exit. A retry is not a crash auto-restart: it
// never counts against the crash circuit breaker.
const AI_CAMERA_RETRIES = 2;
const AI_CAMERA_RETRY_MS = 10 * 1000;
// How long a camera program may take to leave after it announced its own end
// with a "[CAMERA_ERROR] " line before its process tree is ended for it.
const CAMERA_END_WAIT_MS = 5000;

// ── Crash Auto-Restart State ─────────────────────────────────────────────────
// When the Python child exits on its own (a crash), the server starts it
// again after a short delay. Four gates decide, all checked in
// scheduleCrashAutoRestart below: (i) the exit was not operator-driven
// (aiIntentionalStop is latched by the stop/restart/force-kill paths and
// consumed here), (ii) the exit code is not the GPU refusal (a respawn
// would refuse the same way), (iii) app_settings.autorestart_ai is true
// (default ON per user decision 2026-10-21), and (iv) the rolling-window
// circuit breaker has room: at most AI_AUTORESTART_MAX auto-restarts in
// any AI_AUTORESTART_WINDOW_MS.
let aiIntentionalStop = false;   // latched before an operator-driven kill, consumed by the exit handler
let aiRestartInProgress = false; // guards POST /api/ai/restart against concurrent restarts
let aiAutoRestartTimer = null;   // handle to the pending crash auto-restart setTimeout (#2)
const aiAutoRestartTimes = [];   // timestamps of recent auto-restart attempts (rolling breaker window)
const AI_AUTORESTART_DELAY_MS = 3 * 1000;
const AI_AUTORESTART_WINDOW_MS = 10 * 60 * 1000;
const AI_AUTORESTART_MAX = 5;

// Drop breaker timestamps older than the window, then return the count that
// still counts against the circuit breaker. GET /api/ai/process reports this
// as autorestarts_recent so the UI can show how close the breaker is.
function recentAutoRestartCount() {
  const cutoff = Date.now() - AI_AUTORESTART_WINDOW_MS;
  while (aiAutoRestartTimes.length > 0 && aiAutoRestartTimes[0] < cutoff) {
    aiAutoRestartTimes.shift();
  }
  return aiAutoRestartTimes.length;
}

// Cancel a pending crash auto-restart, if one is armed. Called from the
// operator-driven stop / force-kill paths, from every start attempt through
// startAiProcess (a fresh start supersedes an armed timer), and from the
// back end's exit hook: an explicit stop or a fresh start during the 3s
// window between a crash exit and its respawn (or the 10s window of a
// camera retry) must not be undone by the
// still-armed timer (defect #2 — the aiIntentionalStop latch cannot cover
// this, because at stop time there is no child exit left to consume it).
function cancelPendingAutoRestart() {
  if (aiAutoRestartTimer) {
    clearTimeout(aiAutoRestartTimer);
    aiAutoRestartTimer = null;
    console.log('[AI] Pending crash auto-restart cancelled by explicit stop/force-kill');
  }
  if (aiCameraRetryTimer) {
    clearTimeout(aiCameraRetryTimer);
    aiCameraRetryTimer = null;
    console.log('[AI] Pending camera retry cancelled by explicit stop/force-kill/start');
  }
  // The cycle truth ends with its timer's cancellation (defect D7): every
  // caller of this function is an explicit stop/force-kill/start or a
  // shutdown hook, and all of them end the retry cycle by intent. Cleared
  // unconditionally so a stop during an already-fired retry (timer null)
  // cannot leave a stale retrying truth behind.
  aiCameraRetrying = false;
  if (aiCameraEndTimer) {
    clearTimeout(aiCameraEndTimer);
    aiCameraEndTimer = null;
    console.log('[AI] Pending camera end timer cancelled by explicit stop/force-kill/start');
  }
}

// Crash auto-restart: called from the AI child's exit handler for EVERY
// exit; filters and schedules as described in the state block above. Never
// throws: the whole body is guarded, and spawn failures are logged and
// surfaced through aiLastError (which GET /api/ai/process reports).
async function scheduleCrashAutoRestart(exitCode) {
  try {
    // Camera-error exit FIRST, before the explicit-stop latch: the program
    // announces its end with a "[CAMERA_ERROR] " line and can then be ended
    // by the stuck-process tree kill, or by a user Stop racing in while it
    // lingers, so the death can arrive as any code (a forced end is 1), not
    // only the camera code 5. It counts as the camera error when the code
    // says so, when the end was forced after the announcement, or when a
    // camera sentence was received at all in this run. Stop means stop: a
    // user Stop that arrives between the line and the exit still counts as
    // the camera error (the program's own sentence stays on the page), but
    // it arms no retry: the latch is consumed here so it cannot swallow a
    // later genuine crash either, and the paths below keep handling those.
    if (exitCode === AI_EXIT_CAMERA || aiCameraEndForced || aiCameraError) {
      if (aiIntentionalStop) {
        // The camera-error exit was an operator stop (a Stop that raced in
        // while the error lingered, or the stop path's forced end after the
        // announcement): consume the latch exactly once and return WITHOUT
        // arming a retry. Retries happen only when the camera error ended
        // the program by itself. The program's own camera sentence is what
        // the page shows (with no sentence received, the stale trying-again
        // sentence is cleared, exactly like the retries-used-up path below).
        aiIntentionalStop = false;
        console.log('[AI] camera error exit after an operator stop: no retry');
        aiLastError = aiCameraError;
        return;
      }
      // The camera can be busy for a moment and give no picture, then work
      // again minutes later: retry BY ITSELF a bounded number of times
      // before giving up. A retry is not a crash auto-restart: it never
      // counts against the circuit breaker, and it goes through the same
      // startAiProcess(null) guard as the crash path, so the release watch
      // is re-read first (a still-releasing camera refuses the retry and
      // arms the watch's own start instead).
      if (aiCameraRetries < AI_CAMERA_RETRIES) {
        aiCameraRetries += 1;
        aiLastError = `The camera gave no picture. Trying again by itself (try ${aiCameraRetries} of ${AI_CAMERA_RETRIES + 1})...`;
        console.log(`[AI] camera gave no picture: trying again by itself (try ${aiCameraRetries} of ${AI_CAMERA_RETRIES + 1})`);
        aiCameraRetrying = true; // the retry cycle is running: /api/ai/process reports it (defect D7)
        aiCameraRetryTimer = setTimeout(() => {
          aiCameraRetryTimer = null; // fired: the handle would otherwise point at a dead timer
          // oweStart: when this retry has to SPAWN (the camera program left
          // after its camera error), the fresh standby child owes the camera
          // start the retry stands for; it is asked on the ready line.
          // isCameraRetry: this start IS the retry's own, so startAiProcess
          // puts the cycle truth back after its entry cancel clears it.
          startAiProcess(null, { oweStart: true, isCameraRetry: true })
            .then(({ pid }) => {
              console.log(`[AI] camera retry succeeded: new camera program pid ${pid}`);
            })
            .catch((e) => {
              // A refused retry (camera still releasing) arms the release
              // watch's own start; other failures are logged here. The
              // trying-again sentence stays until the next start or online
              // tick replaces it.
              console.error('[AI] camera retry failed:', e && e.message ? e.message : e);
            });
        }, AI_CAMERA_RETRY_MS);
        return;
      }
      // Retries used up: the program's own sentence is what the page shows,
      // followed by nothing else (the breaker text never replaces it). With
      // no sentence received, the stale trying-again sentence is cleared.
      console.log(`[AI] camera error, no auto-restart: ${aiCameraError || 'no camera error text was received'}`);
      aiLastError = aiCameraError;
      aiCameraRetrying = false; // the cycle is over: the page may show the idle truth again (defect D7)
      return;
    }
    if (aiIntentionalStop) {
      // Operator asked for this exit (stop/restart/force-kill): consume the
      // latch exactly once so a genuine crash afterwards can still restart.
      aiIntentionalStop = false;
      console.log('[AI] Auto-restart skipped: exit was an explicit stop or restart');
      return;
    }
    if (exitCode === AI_EXIT_GPU_REQUIRED) {
      // Hardware refusal: the respawn would refuse the same way, never loop.
      console.log('[AI] Auto-restart skipped: GPU-required exit (code 3), not retrying');
      return;
    }
    const settings = await getAppSettings();
    if (!settings.autorestart_ai) {
      console.log('[AI] Auto-restart skipped: disabled by settings (autorestart_ai = false)');
      return;
    }
    const recent = recentAutoRestartCount();
    if (recent >= AI_AUTORESTART_MAX) {
      // While the failing run printed a camera sentence, that sentence stays
      // first on the page: the breaker text must not overwrite the real cause
      // (the breaker count itself keeps working unchanged).
      aiLastError = aiCameraError || `Auto-restart paused: circuit breaker tripped (${recent} auto-restarts in the last 10 minutes)`;
      console.warn(`[AI] Auto-restart skipped: ${aiLastError}`);
      return;
    }
    aiAutoRestartTimes.push(Date.now());
    console.log(`[AI] Crash detected (exit code ${exitCode ?? 'unknown'}): auto-restarting in ${AI_AUTORESTART_DELAY_MS / 1000}s (attempt ${aiAutoRestartTimes.length} of ${AI_AUTORESTART_MAX} per 10-minute window)`);
    aiAutoRestartTimer = setTimeout(() => {
      aiAutoRestartTimer = null; // fired — the handle would otherwise point at a dead timer
      startAiProcess(null) // no req: there is no caller to audit
        .then(({ pid }) => {
          console.log(`[AI] Auto-restart succeeded: new AI child pid ${pid}`);
        })
        .catch((e) => {
          console.error('[AI] Auto-restart failed:', e.message);
          if (!aiLastError) aiLastError = `Auto-restart failed: ${e.message}`;
        });
    }, AI_AUTORESTART_DELAY_MS);
  } catch (e) {
    console.error('[AI] Auto-restart scheduling failed:', e);
  }
}

// AI_TEST_MODE=true lifts the manual-entry AI block (see the /api/ai gate
// below). Declared up here because the AI paths/port depend on it: a test run
// must never share the production enrollment file, pid file or stream port.
const AI_TEST_MODE = process.env.AI_TEST_MODE === 'true';

const AI_EDGE_DIR = path.join(__dirname, '..', 'ai-service', 'edge');
const PROD_ENROLLED_DB = path.join(AI_EDGE_DIR, 'enrolled_students.json');

function aiPaths() {
  const aiDir = AI_EDGE_DIR;
  const script = path.join(aiDir, 'face_recognition.py');
  const pidPath = path.join(aiDir, AI_TEST_MODE ? 'ai.test.pid' : 'ai.pid');
  return { aiDir, script, pidPath };
}

// ONE process per camera program. The venv launcher (venv/Scripts/python.exe)
// starts the real interpreter as its own child on Windows, so every camera
// program ran as two processes with the same command line: two identical
// security-software prompts per start, and a two-process chain behind the
// stuck-after-stop trouble. pythonCommand() reads the venv's pyvenv.cfg and
// returns the real interpreter plus a small bootstrap that adds the venv's
// site-packages, so ONE process runs the script as __main__ with the venv's
// packages. -S keeps the global interpreter's site-packages out of sys.path
// (the venv sets include-system-site-packages = false; its own packages must
// not be shadowed by the machine-wide copies). Non-Windows venvs already run
// one interpreter (venv/bin/python), so they keep the launcher directly.
const PY_BOOTSTRAP = [
  'import sys, site, runpy',
  'site.addsitedir(sys.argv[1])',
  'sys.argv = sys.argv[2:]',
  "runpy.run_path(sys.argv[0], run_name='__main__')",
].join('\n');

function pythonCommand() {
  const venvDir = path.join(AI_EDGE_DIR, 'venv');
  if (os.platform() !== 'win32') {
    return { cmd: path.join(venvDir, 'bin', 'python'), args: ['-u'] };
  }
  try {
    const cfg = fs.readFileSync(path.join(venvDir, 'pyvenv.cfg'), 'utf8');
    const raw = (cfg.match(/^\s*executable\s*=\s*(.+?)\s*$/m) || [])[1];
    if (raw) {
      const real = path.isAbsolute(raw) ? raw : path.resolve(venvDir, raw);
      if (fs.existsSync(real)) {
        return {
          cmd: real,
          args: ['-S', '-u', '-c', PY_BOOTSTRAP, path.join(venvDir, 'Lib', 'site-packages')],
        };
      }
    }
  } catch (e) { /* fall back to the launcher below */ }
  console.log('[AI] pyvenv.cfg is missing or has no usable executable line: starting the venv launcher instead (two processes).');
  return { cmd: path.join(venvDir, 'Scripts', 'python.exe'), args: ['-u'] };
}

// The single source of truth for the face-enrollment file. Production uses
// ai-service/edge/enrolled_students.json; AI_TEST_MODE uses a separate file
// (enrolled_students.test.json, or PRISM_ENROLLED_DB, relative to
// ai-service/edge). The same path is handed to every Python child via the
// PRISM_ENROLLED_DB env var so Express and Python always agree.
const ENROLLED_DB_PATH = (() => {
  if (!AI_TEST_MODE) return PROD_ENROLLED_DB;
  const override = String(process.env.PRISM_ENROLLED_DB || '').trim();
  const p = path.resolve(AI_EDGE_DIR, override || 'enrolled_students.test.json');
  if (p === path.resolve(PROD_ENROLLED_DB)) {
    throw new Error('PRISM_ENROLLED_DB must not point at the production enrolled_students.json while AI_TEST_MODE=true.');
  }
  return p;
})();
function enrolledDbPath() {
  return ENROLLED_DB_PATH;
}

// Port the Python child's MJPEG live-stream server listens on (passed as
// face_recognition.py --stream-port). Production keeps 5174; AI_TEST_MODE
// defaults to 5175 so a test run never collides with the production AI.
// AI_PORT overrides either. If something still holds this port after a server
// restart, an orphaned Python process survived its parent Express process.
const AI_PORT = (() => {
  const fallback = AI_TEST_MODE ? 5175 : 5174;
  const raw = String(process.env.AI_PORT || '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`AI_PORT must be an integer port (1-65535), got "${raw}".`);
  }
  return n;
})();

// Read/clear the ai.pid file written by /api/ai/start. Both swallow errors:
// a missing or unreadable pid file just means "no PID recorded".
function readAiPid() {
  try {
    const raw = fs.readFileSync(aiPaths().pidPath, 'utf-8').trim();
    const pid = parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (_) {
    return null;
  }
}

function clearAiPid() {
  try {
    fs.unlinkSync(aiPaths().pidPath);
  } catch (_) { /* already gone — fine */ }
}

// Existence probe only: signal 0 is dropped, it never terminates the target.
// Throws ESRCH when the process is gone; EPERM means it exists but is owned
// by someone else — still "alive" for our purposes.
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Find the PID of whatever process has a LOCAL TCP socket on `port` (i.e. is
// listening or connected on it). Windows: netstat -ano piped through findstr;
// non-Windows: lsof. Callback receives the numeric PID or null. Parse the
// LOCAL-address column so an ESTABLISHED row whose REMOTE port happens to be
// 5174 is not misread as "the port is taken".
function findPortPid(port, cb) {
  const cmd = os.platform() === 'win32'
    ? `netstat -ano -p tcp | findstr :${port}`
    : `lsof -ti tcp:${port} -sTCP:LISTEN`;
  exec(cmd, { windowsHide: true }, (err, stdout) => {
    if (err && !stdout) return cb(null); // findstr exits 1 on no match
    if (os.platform() !== 'win32') {
      // lsof -t prints bare PIDs, one per line (already LISTEN-filtered).
      const pid = parseInt(String(stdout).trim().split(/\s+/)[0], 10);
      return cb(Number.isInteger(pid) && pid > 0 ? pid : null);
    }
    for (const line of String(stdout).split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 2) continue;
      const localAddr = cols[1] || '';
      if (!localAddr.endsWith(`:${port}`)) continue;
      // Only a LISTENING socket is a program holding the port. A connection
      // that is still dying (TIME_WAIT, FIN_WAIT, CLOSE_WAIT) prints the
      // last owner's id: on 2026-12-21 a dead process was called an orphan
      // that way and the Camera page offered no Start AI.
      if (!cols.includes('LISTENING')) continue;
      const pid = parseInt(cols[cols.length - 1], 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try { process.kill(pid, 0); } catch (_) { continue; } // nobody home
      return cb(pid);
    }
    cb(null);
  });
}

// Startup reconciliation (#15 zombie cleanup): if this Express process dies
// while Python is running, ai.pid survives with a live PID and the orphaned
// Python keeps holding the camera + stream port. On boot: a stale PID (its
// process is gone) is just cleared; a PID that is alive AND the stream port
// is held by THAT SAME PID is treated as our leftover and terminated, so a fresh
// /api/ai/start gets a clean camera. The old child cannot be re-adopted (we
// have no ChildProcess handle for it), so ai.pid is cleared either way — this
// server instance is not its supervisor.
function reconcileAiPid() {
  const pid = readAiPid();
  if (!pid) return; // normal case — nothing recorded

  if (!isPidAlive(pid)) {
    console.log(`[AI] Startup: ai.pid holds dead PID ${pid} — clearing stale file`);
    clearAiPid();
    return;
  }

  console.log(`[AI] Startup: ai.pid holds live PID ${pid} — checking port ${AI_PORT}...`);
  findPortPid(AI_PORT, (portPid) => {
    if (portPid && portPid !== pid) {
      // Windows reuses PIDs: the recorded one may now be an unrelated
      // program. Kill nothing; an admin can use the force-kill button
      // (DELETE /api/ai/process), which targets the port holder directly.
      console.log(`[AI] Startup: port ${AI_PORT} is held by PID ${portPid}, not the recorded PID ${pid} — killing nothing; use the force stop in Admin Panel → AI if it is a stuck AI`);
    } else if (portPid) {
      console.log(`[AI] Startup: port ${AI_PORT} is occupied (PID ${portPid}) — PID ${pid} looks like an orphaned AI child; killing it`);
      try {
        killPidTree(pid);
        console.log(`[AI] Startup: orphaned AI PID ${pid} terminated`);
      } catch (e) {
        console.warn(`[AI] Startup: could not kill orphaned PID ${pid}:`, e.message);
      }
    } else {
      console.log(`[AI] Startup: PID ${pid} is alive but port ${AI_PORT} is free — leaving it alone; clearing ai.pid`);
    }
    clearAiPid();
  });
}

// ── Auth helpers ─────────────────────────────────────────────────────────────
// Verifies the caller's JWT (from `Authorization: Bearer <token>`), looks up
// their profile via the service-role client, and only continues if role==='admin'.
// Attaches { id, role } as req.actor for downstream handlers.
async function requireAdmin(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing token' });
    if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return res.status(401).json({ error: 'Invalid token' });

    const { data: profile, error: pErr } = await supabase
      .from('profiles')
      .select('id, role')
      .eq('id', userData.user.id)
      .maybeSingle();
    if (pErr || !profile) return res.status(403).json({ error: 'No profile' });
    if (profile.role !== 'admin') return res.status(403).json({ error: 'Admin only' });

    req.actor = { id: profile.id, role: profile.role };
    next();
  } catch (e) {
    console.error('requireAdmin failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
}

// Same as requireAdmin but allows role === 'admin' OR 'teacher'. Used for the
// AI restart endpoint (POST /api/ai/restart): the Admin Panel's Restart
// buttons and the admin Dashboard card call it (both administrator features,
// kept as today), and a teacher stays allowed as before. Parents stay blocked.
async function requireAdminOrTeacher(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing token' });
    if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return res.status(401).json({ error: 'Invalid token' });

    const { data: profile, error: pErr } = await supabase
      .from('profiles')
      .select('id, role')
      .eq('id', userData.user.id)
      .maybeSingle();
    if (pErr || !profile) return res.status(403).json({ error: 'No profile' });
    if (profile.role !== 'admin' && profile.role !== 'teacher') {
      return res.status(403).json({ error: 'Admin or teacher only' });
    }

    req.actor = { id: profile.id, role: profile.role };
    next();
  } catch (e) {
    console.error('requireAdminOrTeacher failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
}

// Same pattern but allows any staff role: 'admin' or 'teacher'.
// Used for the read-only live-feed endpoints (GET /api/ai/process, GET
// /api/ai/enrolled) that both staff roles need on the Camera page and the
// Admin Panel. GET /api/attendance is the camera page's own poll and is
// requireTeacher now. Parents stay blocked.
async function requireStaff(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing token' });
    if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return res.status(401).json({ error: 'Invalid token' });

    const { data: profile, error: pErr } = await supabase
      .from('profiles')
      .select('id, role')
      .eq('id', userData.user.id)
      .maybeSingle();
    if (pErr || !profile) return res.status(403).json({ error: 'No profile' });
    if (!['admin', 'teacher'].includes(profile.role)) {
      return res.status(403).json({ error: 'Staff only' });
    }

    req.actor = { id: profile.id, role: profile.role };
    next();
  } catch (e) {
    console.error('requireStaff failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
}

// Teacher-only variant: only role === 'teacher'. The camera page and every
// route only that page uses are teacher features (decision 2026-12-21: the
// administrator gets nothing of the camera page), so an administrator calling
// them directly is refused here with 'Teacher only'.
async function requireTeacher(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing token' });
    if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return res.status(401).json({ error: 'Invalid token' });

    const { data: profile, error: pErr } = await supabase
      .from('profiles')
      .select('id, role')
      .eq('id', userData.user.id)
      .maybeSingle();
    if (pErr || !profile) return res.status(403).json({ error: 'No profile' });
    if (profile.role !== 'teacher') return res.status(403).json({ error: 'Teacher only' });

    req.actor = { id: profile.id, role: profile.role };
    next();
  } catch (e) {
    console.error('requireTeacher failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
}

// Machine-to-machine guard for POST /api/attendance (the AI bridge from
// face_recognition.py). That call carries no user JWT, so it is protected by
// a shared secret instead: set AI_BRIDGE_KEY in server/.env AND in the Python
// process's environment (same value — see server/.env.example), and the
// sender must pass it as the X-API-Key header. Requests without the header,
// with a wrong value, or while AI_BRIDGE_KEY is unset are rejected with 401.
function requireBridgeKey(req, res, next) {
  const expected = process.env.AI_BRIDGE_KEY || '';
  const provided = req.get('X-API-Key') || '';
  if (!expected || provided !== expected) {
    return res.status(401).json({ error: 'Invalid or missing API key' });
  }
  next();
}

// Fire-and-forget audit log writer. Never throws; logs failures only.
function logAudit(actorId, action, targetId, metadata) {
  if (!supabase) return;
  supabase
    .from('audit_logs')
    .insert({
      actor_id: actorId,
      action,
      target_type: 'user',
      target_id: targetId,
      metadata: metadata || {},
    })
    .then(({ error }) => {
      if (error) console.error(`[audit] insert "${action}" failed:`, error.message);
    }, (err) => {
      console.error(`[audit] insert "${action}" rejected:`, err);
    });
}

// ── Engagement pipeline (fire-and-forget) ────────────────────────────────────
// The Edge AI payload can carry per-detection emotion data. Every tick that
// carries emotions is sampled into engagement_records. Unlike attendance,
// this is NOT deduplicated to the first sighting per day: session percentages
// ("disengaged in N% of today's session") need continuous samples. After
// each batch, aggregate_engagement rebuilds the student's
// engagement_summaries row for the date, and a homeroom-teacher notification
// fires the first time a student crosses the at-risk line for that date.

// Server-side half of the note-taking rule (the 60-second sustained no-face
// rule lives in the Python edge): when the class-average disengagement
// exceeds this threshold, the whole class is doing the same low-attention
// activity (e.g. writing notes), so individual at-risk flags are skipped.
const ENGAGEMENT_CLASS_GATE_PCT = 60;

// Detection -> student resolution cache for the engagement pass. The payload
// repeats every SEND_INTERVAL (10s), so caching the UUID/name lookup keeps
// the per-tick DB load flat. Bounded by the roster size.
const engagementStudentCache = new Map();

// Same resolution order as the attendance bridge: UUID first (exact even for
// namesakes), then case-insensitive name matching disambiguated by the
// payload's class name when several students share a name. Returns the
// students row (id, full_name, class_section_id) or null.
async function resolveEngagementStudent(det) {
  const bareName = (det.student_name || '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .trim();
  if (!bareName || bareName.toLowerCase() === 'unknown') return null;

  const detUuid = String(det.student_uuid || '').trim();
  const uuidKey = detUuid ? `uuid:${detUuid}` : null;
  const nameKey = `name:${bareName.toLowerCase()}`;

  if (uuidKey && engagementStudentCache.has(uuidKey)) {
    return engagementStudentCache.get(uuidKey);
  }
  if (!uuidKey && engagementStudentCache.has(nameKey)) {
    return engagementStudentCache.get(nameKey);
  }

  let student = null;

  if (detUuid) {
    const { data: byUuid, error: uuidErr } = await supabase
      .from('students')
      .select('id, full_name, class_section_id')
      .eq('id', detUuid)
      .maybeSingle();
    if (uuidErr) {
      // Not cached: a transient error may succeed on the next tick.
      console.warn(`[engagement] UUID lookup error for ${detUuid}:`, uuidErr.message);
      return null;
    }
    student = byUuid || null;
  }

  // Name fallback only for legacy name-only enrollments: an unresolved UUID
  // must never be re-matched by name (it could pick a namesake).
  if (!student && !detUuid) {
    const { data: matches, error: lookupErr } = await supabase
      .from('students')
      .select('id, full_name, class_section_id, class_section:class_sections(name)')
      .ilike('full_name', bareName);
    if (lookupErr) {
      console.warn(`[engagement] lookup error for "${bareName}":`, lookupErr.message);
    } else if (matches && matches.length === 1) {
      student = matches[0];
    } else if (matches && matches.length > 1) {
      // Namesake disambiguation via the payload's class name (same rule as
      // the attendance bridge): only pick when it uniquely resolves one
      // student, otherwise leave null (never guess).
      const detClass = (det.student_class || '').trim().toLowerCase();
      const byClass = detClass
        ? matches.filter((m) => (m.class_section?.name || '').trim().toLowerCase() === detClass)
        : [];
      if (byClass.length === 1) student = byClass[0];
    }
  }

  if (student) {
    if (uuidKey) engagementStudentCache.set(uuidKey, student);
    engagementStudentCache.set(nameKey, student);
  } else if (uuidKey) {
    // Negative cache: a dead UUID must not re-query on every 10s tick.
    engagementStudentCache.set(uuidKey, null);
  }
  return student;
}

// Share of a session that counts toward "at risk": time disengaged plus
// time off camera (no_face). This is the same total aggregate_engagement
// (0008) compares with engagement_at_risk_threshold to set at_risk, so the
// class gate, the alert and the rolling risk score all use one definition.
// Inputs and result are 0-1 fractions.
function concernShare(row) {
  return (Number(row && row.disengaged_pct) || 0) + (Number(row && row.no_face_pct) || 0);
}

// Aggregate one student's day summary, then apply the class gate and the
// at-risk alert. Runs inside the fire-and-forget chain only: every failure
// logs and never touches the attendance response.
async function aggregateEngagementForStudent(studentId, dateStr) {
  try {
    // 1) Pre-aggregation at_risk: the alert must fire only on a false ->
    //    true flip within the same date, never once per tick.
    const { data: prev } = await supabase
      .from('engagement_summaries')
      .select('at_risk')
      .eq('student_id', studentId)
      .eq('date', dateStr)
      .maybeSingle();

    // 2) Rebuild the day summary from engagement_records (DB-side RPC).
    const { error: rpcErr } = await supabase.rpc('aggregate_engagement', {
      p_student_id: studentId,
      p_date: dateStr,
    });
    if (rpcErr) {
      console.warn('[engagement] aggregate_engagement RPC failed:', rpcErr.message);
      return;
    }

    // 3) Fresh summary plus the student's class membership (for the gate
    //    and the homeroom-teacher lookup).
    const { data: summary, error: sumErr } = await supabase
      .from('engagement_summaries')
      .select('at_risk, disengaged_pct, no_face_pct, student:students(full_name, class_section_id)')
      .eq('student_id', studentId)
      .eq('date', dateStr)
      .maybeSingle();
    if (sumErr) {
      console.warn('[engagement] summary read failed:', sumErr.message);
      return;
    }
    if (!summary || !summary.at_risk) return;

    // 4) Class-average gate: when most of the class is disengaged or off
    //    camera the reading is ambient (collective note-writing, a camera
    //    pointed away), not an individual problem. Uses the same
    //    disengaged + off-camera total as the at_risk flag. Un-flag the student so the summary endpoint stays
    //    consistent with the skip decision.
    const sectionId = summary.student?.class_section_id || null;
    if (sectionId) {
      const { data: classRows, error: clsErr } = await supabase
        .from('engagement_summaries')
        .select('disengaged_pct, no_face_pct, students!inner(class_section_id)')
        .eq('date', dateStr)
        .eq('students.class_section_id', sectionId);
      if (clsErr) {
        console.warn('[engagement] class-average lookup failed:', clsErr.message);
      } else if (Array.isArray(classRows) && classRows.length > 0) {
        const classAvg = classRows.reduce(
          (sum, r) => sum + concernShare(r),
          0
        ) / classRows.length;
        // engagement_summaries stores the *_pct columns as 0-1 fractions,
        // so compare in fraction space; the constant keeps its percent scale.
        if (classAvg > ENGAGEMENT_CLASS_GATE_PCT / 100) {
          const { error: unflagErr } = await supabase
            .from('engagement_summaries')
            .update({ at_risk: false })
            .eq('student_id', studentId)
            .eq('date', dateStr);
          if (unflagErr) {
            console.warn('[engagement] class-gate unflag failed:', unflagErr.message);
          }
          return;
        }
      }
    }

    // 5) Newly at-risk only: a pre-existing true flag means the alert for
    //    this date already went out (or the flag was up) — never re-alert.
    if (prev && prev.at_risk) return;

    let teacherId = null;
    if (sectionId) {
      const { data: section } = await supabase
        .from('class_sections')
        .select('homeroom_teacher_id')
        .eq('id', sectionId)
        .maybeSingle();
      teacherId = section?.homeroom_teacher_id || null;
    }
    if (!teacherId) return;

    const studentName = summary.student?.full_name || 'A student';
    // Both parts of the at_risk total, so the teacher sees why the student
    // was flagged. 0-1 fractions in the DB; scaled to percent for text.
    const disengagedPct = Math.round((Number(summary.disengaged_pct) || 0) * 100);
    const offCameraPct = Math.round((Number(summary.no_face_pct) || 0) * 100);
    const { error: nErr } = await supabase.from('notifications').insert({
      recipient_id: teacherId,
      scope: 'user',
      type: 'engagement',
      title: `${studentName} engagement concern`,
      body: `${studentName}: disengaged ${disengagedPct}%, off camera ${offCameraPct}% of today's session.`,
    });
    if (nErr) console.warn('[engagement] at-risk notification failed:', nErr.message);
  } catch (e) {
    console.error('[engagement] aggregation pipeline threw:', e);
  }
}

// ── Rolling risk scoring (fire-and-forget) ──────────────────────────────────
// Where the same-day summary answers "how did today go", the risk score
// answers "where is this student heading": a two-week rolling view over
// engagement_summaries, rebuilt on every tick right after the day
// summary, that teachers read on the dashboard risk panel
// (GET /api/engagement/risk, GET /api/engagement/trends).

// Lookback window: the target date + the 13 days before it. The fewer
// than 3 available days the data cannot support a trend, so the score
// stays null until then (low band, reason text says why).
const RISK_WINDOW_DAYS = 14;
const RISK_MIN_DAYS = 3;
// Band cutoffs. The 60 high cutoff is the same line the same-day
// summary uses (engagement_at_risk_threshold defaults to 0.60 in the
// 0008 migration), so "at risk today" and "high risk trend" mean the
// same intensity of disengagement.
const RISK_BAND_HIGH = 60;
const RISK_BAND_WATCH = 35;

// Pure math, no DB: build the risk columns from one student's ascending
// engagement_summaries rows inside the window (days WITH data only).
// Kept separate from the queries so the trends endpoint can reuse it
// for its compute-on-demand path. *_pct inputs are 0-1 fractions, the
// engagement_summaries storage scale. Every figure here is the
// concernShare (disengaged + off camera), the same total the daily at_risk
// flag uses; the stored rolling_disengaged / recent_disengaged columns keep
// their original names but hold that total.
function computeRiskStats(windowRows) {
  const n = windowRows.length;
  if (n < RISK_MIN_DAYS) {
    return {
      rolling: null,
      recent: null,
      slope: null,
      risk_score: null,
      risk_band: 'low',
      trigger_reason: `Not enough history yet (${n} day(s))`,
    };
  }

  const mean = (arr) => arr.reduce((sum, v) => sum + v, 0) / arr.length;
  const rolling = mean(windowRows.map(concernShare));
  const recent = mean(windowRows.slice(-3).map(concernShare));

  // Ordinary least squares slope of the concern share against the day
  // index (0, 1, 2, ...) over the available days: fraction per day.
  const yMean = rolling;
  const xMean = (n - 1) / 2;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const y = concernShare(windowRows[i]);
    num += (i - xMean) * (y - yMean);
    den += (i - xMean) * (i - xMean);
  }
  const slope = den === 0 ? 0 : num / den;

  const level = 0.55 * rolling + 0.35 * recent;
  const trendFactor = Math.max(-1, Math.min(1, slope * 10));
  const riskScore = Math.round(Math.min(100, Math.max(0, level * 100 + 25 * trendFactor)));
  const riskBand = riskScore >= RISK_BAND_HIGH ? 'high' : riskScore >= RISK_BAND_WATCH ? 'watch' : 'low';

  const trendWord = slope > 0.005 ? 'worsening' : slope < -0.005 ? 'improving' : 'flat';
  // Fractions -> human text: whole-number percents, slope in
  // percentage points per day with 1 decimal.
  const slopeText = (Math.round(slope * 1000) / 10).toFixed(1);
  const triggerReason = `Disengaged or off camera: two-week average ${Math.round(rolling * 100)}%, recent three days ${Math.round(recent * 100)}%, trend ${trendWord} (slope ${slopeText} points/day)`;

  return {
    rolling,
    recent,
    slope,
    risk_score: riskScore,
    risk_band: riskBand,
    trigger_reason: triggerReason,
  };
}

// Read one student's window, compute the stats and upsert today's row.
// Returns the stats; throws on DB failure so each caller decides how to
// degrade (the tick chain logs, the lazy loop skips, trends reports).
async function computeRiskForStudent(studentId, dateStr) {
  const start = new Date(`${dateStr}T00:00:00`);
  start.setDate(start.getDate() - (RISK_WINDOW_DAYS - 1));

  const { data: windowRows, error } = await supabase
    .from('engagement_summaries')
    .select('date, disengaged_pct, no_face_pct')
    .eq('student_id', studentId)
    .gte('date', localDateStr(start))
    .lte('date', dateStr)
    .order('date', { ascending: true });
  if (error) throw new Error(`risk window query failed: ${error.message}`);

  const stats = computeRiskStats(windowRows || []);

  const { error: upErr } = await supabase
    .from('engagement_risk_scores')
    .upsert({
      student_id: studentId,
      date: dateStr,
      window_days: RISK_WINDOW_DAYS,
      rolling_disengaged: stats.rolling,
      recent_disengaged: stats.recent,
      trend_slope: stats.slope,
      risk_score: stats.risk_score,
      risk_band: stats.risk_band,
      trigger_reason: stats.trigger_reason,
      computed_at: new Date().toISOString(),
    }, { onConflict: 'student_id,date,window_days' });
  if (upErr) throw new Error(`risk upsert failed: ${upErr.message}`);

  return stats;
}

// Rolling risk score + the cross-day trend alert. Called from the bridge
// tick chain right after aggregateEngagementForStudent, so it inherits
// the same fire-and-forget discipline: it runs inside its own try/catch,
// every failure logs, and nothing it does can reach the attendance
// response.
async function updateRiskScore(studentId, dateStr) {
  try {
    if (!supabase) return;
    const stats = await computeRiskForStudent(studentId, dateStr);

    // The alert marks the DAY the trend first crosses the high line: a
    // watch -> high flip fires once, a high -> high day stays silent.
    if (stats.risk_band !== 'high') return;
    const { data: prior } = await supabase
      .from('engagement_risk_scores')
      .select('risk_band')
      .eq('student_id', studentId)
      .lt('date', dateStr)
      .order('date', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (prior && prior.risk_band === 'high') return;

    // Recipient is the homeroom teacher ONLY, never an admin copy
    // (explicit user decision 2026-10-21).
    const { data: student } = await supabase
      .from('students')
      .select('full_name, class_section:class_sections(homeroom_teacher_id)')
      .eq('id', studentId)
      .maybeSingle();
    const teacherId = student?.class_section?.homeroom_teacher_id || null;
    if (!teacherId) return; // no homeroom teacher on the section: skip silently

    const name = student?.full_name || 'A student';
    const { error: nErr } = await supabase.from('notifications').insert({
      recipient_id: teacherId,
      scope: 'user',
      type: 'engagement',
      title: `${name} at-risk trend`,
      body: `${stats.trigger_reason}. Their two-week engagement trend has crossed the high-risk line.`,
    });
    if (nErr) console.warn('[risk] trend notification failed:', nErr.message);
  } catch (e) {
    console.error('[risk] updateRiskScore threw:', e);
  }
}

// Sample one payload's emotion-carrying detections into engagement_records,
// then aggregate every sampled student for the date. One record per student
// per tick (a duplicated face match in the same payload must not double-
// weight a sample). Fire-and-forget.
async function persistEngagementBatch(detections, classroomId, dateStr) {
  if (!supabase) return;
  const sampled = new Map(); // student_id -> resolved students row
  try {
    for (const det of detections) {
      // A looking-away sample has engagement_state but no emotion (the
      // edge AI sends emotion null rather than a guessed one); keep it so
      // its disengaged time still counts. Needs migration 0016.
      if (!det || (!det.emotion && !det.engagement_state)) continue;
      const student = await resolveEngagementStudent(det);
      if (!student || sampled.has(student.id)) continue;

      // Feeling-reading consent gate (decision A2, 2026-11-24): a feeling
      // reading is stored only when the child's latest consent is a yes
      // given under the CURRENT consent form version. Lookups are cached
      // for 60s (feelingConsent.js). Any lookup failure stores nothing for
      // this tick and logs one warning below: a privacy promise must fail
      // closed, never open.
      const version = await feelingConsent.getCurrentBiometricVersion();
      const consent = await feelingConsent.getLatestConsent(student.id);
      if (version.error || consent.error) {
        console.warn(`[engagement] consent check failed for ${student.full_name}, feeling record skipped this tick:`, version.error || consent.error);
        continue;
      }
      if (!feelingConsent.allowsFeelingReadings(consent.consent, version.version)) continue;

      sampled.set(student.id, student);
      const { error: engErr } = await supabase
        .from('engagement_records')
        .insert({
          student_id: student.id,
          date: dateStr,
          emotion: det.emotion || null,
          engagement_state: det.engagement_state || 'attentive',
          confidence: det.emotion_confidence || null,
          classroom_id: classroomId || null,
        });
      if (engErr) {
        console.warn(`[engagement] record insert failed for ${student.full_name}:`, engErr.message);
      }
    }
    if (sampled.size === 0) return;
    console.log(`[engagement] sampled ${sampled.size} student(s) for ${dateStr}`);
    for (const sid of sampled.keys()) {
      await aggregateEngagementForStudent(sid, dateStr);
      // Rolling two-week risk + the cross-day trend alert, rebuilt on
      // the same data the summary just landed. Fire-and-forget like the
      // aggregation step: updateRiskScore catches everything itself.
      await updateRiskScore(sid, dateStr);
    }
  } catch (e) {
    console.error('[engagement] batch persistence threw:', e);
  }
}

const VALID_ROLES = ['admin', 'teacher', 'parent'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── API ROUTES ───────────────────────────────────────────────────────────────

if (AI_TEST_MODE) {
  console.log('[AI] AI_TEST_MODE=true: camera detections ENABLED (test project only)');
  console.log(`[AI] AI_TEST_MODE: enrollment file ${path.basename(enrolledDbPath())}, pid file ${path.basename(aiPaths().pidPath)}, stream port ${AI_PORT}`);
}

// Health check
app.get('/api/health', (req, res) => {
  // Piggyback the midnight rollover on the dashboard's 5-second health poll
  // so the day resets promptly even when no detections are coming in.
  resetIfNewDay();
  res.json({
    status: 'ok',
    aiStatus: liveData.aiStatus,
    // The standby truth for the dashboard badge: true only while a ready
    // standby camera program really exists (standbyState.standby).
    aiStandby: standbyState.standby,
    // Live values only while the AI link is up: after Stop AI the in-memory
    // list stays (GET /api/attendance serves it as "N detections today"), so
    // the health card would otherwise keep showing a stale detection time and
    // a live tracked count while the AI is offline.
    lastUpdate: liveData.aiStatus === 'online' ? liveData.lastUpdate : null,
    studentsTracked: liveData.aiStatus === 'online' ? liveData.studentsTracked : 0,
    uptimeSeconds: Math.floor(process.uptime()),
    supabaseEnabled: Boolean(supabase),
  });
});

// GET: Fetch all live data (for React dashboard polling). Teacher-only (the
// camera page's own live detections poll): parents must not see the
// school-wide live feed.
//
// The in-memory rows only record what the camera saw, so a teacher's manual
// mark made afterwards (e.g. 'absent' for a child who walked past the camera
// and went home) would never reach the live feed. The attendance_records row
// is the source of truth (the AI insert never overwrites an existing row;
// the teacher's upsert always does), so each row's status is overlaid with
// today's database status before it is served. If the lookup fails the raw
// camera rows are still returned, flagged statusFromDb: false.
app.get('/api/attendance', requireTeacher, async (req, res) => {
  resetIfNewDay();
  const rows = liveData.attendanceToday.map((r) => ({ ...r }));
  // Only well-formed UUIDs: one malformed payload id would fail the whole
  // .in() query and drop the overlay for every row.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const idOf = (r) => [r.dbStudentId, r.studentUuid].find((v) => UUID_RE.test(String(v || '')));
  const ids = [...new Set(rows.map(idOf).filter(Boolean))];
  if (supabase && ids.length > 0) {
    try {
      const { data: records, error } = await supabase
        .from('attendance_records')
        .select('student_id, status, marked_by')
        .eq('date', currentDay)
        .in('student_id', ids);
      if (error) throw error;
      const byStudent = new Map((records || []).map((rec) => [rec.student_id, rec]));
      for (const row of rows) {
        const rec = byStudent.get(idOf(row));
        if (!rec) continue;
        row.cameraStatus = row.status;
        row.status = rec.status;
        row.manualMark = rec.marked_by != null; // set by a teacher, not the AI
        row.statusFromDb = true;
      }
    } catch (e) {
      console.warn('[live feed] attendance_records overlay failed:', e?.message || e);
      rows.forEach((r) => { r.statusFromDb = false; });
    }
  }
  res.json({ ...liveData, attendanceToday: rows });
});

// POST: Receive attendance data from Python AI — guarded by the shared
// AI_BRIDGE_KEY secret (X-API-Key header), not a user JWT.
app.post('/api/attendance', requireBridgeKey, async (req, res) => {
  // Roll the day over first — otherwise a detection just after midnight would
  // be dropped as a duplicate of yesterday's check-in.
  resetIfNewDay();

  const { timestamp, detections, classroom_id } = req.body;

  if (!detections || !Array.isArray(detections)) {
    return res.status(400).json({ error: 'Invalid payload. Expected "detections" array.' });
  }

  // Late cutoff from the Admin Panel's settings row (cached, fail-safe).
  const settings = await getAppSettings();
  const [cutH, cutM] = String(settings.late_cutoff || SETTINGS_DEFAULTS.late_cutoff)
    .split(':').map(Number);
  const lateHour = Number.isFinite(cutH) ? cutH : 8;
  const lateMinute = Number.isFinite(cutM) ? cutM : 0;

  liveData.aiStatus = 'online';
  // The program just proved the camera works: its camera-retry budget
  // refills, so a later no-picture exit gets the full bounded retries again.
  aiCameraRetries = 0;
  liveData.lastUpdate = timestamp || new Date().toISOString();

  // Collect detections that are NEW this request (not already in presentToday).
  // We persist only these to Supabase to avoid hammering the DB with re-upserts
  // on the same student across the SEND_INTERVAL ticks from the Python loop.
  const freshDetections = [];

  for (const det of detections) {
    const studentKey = detectionKey(det);

    // Synthetic engagement-only rows (engagement_only: true, emitted by
    // the Python edge's 60-second absence rule) are NOT real camera
    // sightings: they must never mark attendance or push a live-feed
    // row. The engagement sampler below still reads them (their
    // engagement_state 'no_face' is a real sample), so the skip lives
    // ONLY in this attendance pass.
    if (det.engagement_only === true) continue;

    // Skip if already marked present today
    if (presentToday.has(studentKey)) continue;
    presentToday.add(studentKey);

    // Determine status based on time vs. the configured late cutoff. Strict
    // minute compare keeps the old hardcoded 08:00 rule's behaviour exactly.
    const now = new Date();
    const hour = now.getHours();
    const minute = now.getMinutes();
    const isLate = (hour > lateHour) || (hour === lateHour && minute > lateMinute);
    const status = isLate ? 'late' : 'present';

    const timeIn = now.toLocaleTimeString('en-US', {
      hour: '2-digit', minute: '2-digit', hour12: true
    });

    // Year/class start null on purpose: the AI payload carries no year at
    // all (the old hardcoded student_year was removed Python-side), so the
    // async DB resolution below patches the row with the real
    // students.year_num + class_sections.name as soon as it lands (Camera
    // renders empty until then, which is honest).
    liveData.attendanceToday.push({
      studentId: liveData.attendanceToday.length + 1,
      name: det.student_name,
      year: null,
      class: null,
      status: status,
      timeIn: timeIn,
      timeOut: '-',
      similarity: det.similarity_score,
      studentUuid: det.student_uuid || null, // set by UUID-based enrollments (#18)
      detKey: studentKey, // identity used to patch this row after DB resolution
    });

    liveData.studentsTracked += 1; // the AI Status card's live count for this run

    console.log(`[✓] ${det.student_name} → ${status.toUpperCase()} at ${timeIn} (similarity: ${det.similarity_score})`);

    // Remember this fresh detection for the async DB write below
    freshDetections.push({ det, status, now });
  }

  // ── Respond to Python immediately ────────────────────────────────────────
  // Existing response shape preserved — Python logs `totalPresent` from this.
  res.json({
    success: true,
    message: `Processed ${detections.length} detection(s)`,
    totalPresent: presentToday.size,
  });

  // ── Persist to Supabase (fire-and-forget) ────────────────────────────────────
  // Runs AFTER the response is sent so the Python POST returns fast. A failure
  // here only logs — it never crashes the response or the in-memory store.
  // NEG-1: the "nothing fresh to mark" early return used to live HERE, at
  // handler level, which silently dropped the engagement capture below: after
  // each student's first sighting of the day every later tick arrived with
  // freshDetections empty and was discarded before sampling could run. The
  // guard now lives inside the detached block, so it skips only the attendance
  // persistence and the handler always falls through to the engagement block.
  (async () => {
    if (!supabase || freshDetections.length === 0) return;

    for (const { det, status, now } of freshDetections) {
      try {
        // 1) Strip any trailing "(...)" suffix from the name. The Python script
        //    already splits it before sending, but we defensively strip here so
        //    the bridge is robust to either form.
        const bareName = (det.student_name || '')
          .replace(/\s*\([^)]*\)\s*$/, '')
          .trim();

        if (!bareName || bareName.toLowerCase() === 'unknown') {
          continue;
        }

        let student = null;

        // 2) UUID-first resolution (#18): new enrollments carry the students.id
        //    straight through the camera payload, which is exact even when
        //    several students share a name. Only fall back to name matching
        //    when the UUID is missing (old, name-only enrollments).
        const detUuid = String(det.student_uuid || '').trim();
        if (detUuid) {
          const { data: byUuid, error: uuidErr } = await supabase
            .from('students')
            .select('id, year_num, class_section:class_sections(name, year_num)')
            .eq('id', detUuid)
            .maybeSingle();
          // A UUID-linked enrollment is authoritative: if it does not resolve
          // (lookup error, or the id is not in THIS database) skip the
          // detection instead of falling back to the name match, which could
          // mark a namesake present.
          if (uuidErr) {
            console.warn(`[Supabase] UUID lookup error for ${detUuid} ("${bareName}") — skipping detection:`, uuidErr.message);
            continue;
          }
          if (!byUuid) {
            console.warn(`[Supabase] student_uuid ${detUuid} not found for "${bareName}" — skipping detection (no name fallback for UUID-linked enrollments)`);
            continue;
          }
          student = byUuid;
          console.log(`[Supabase] "${bareName}" resolved by student_uuid → ${student.id}`);
        }

        // 3) Name-based fallback: look up the student by full_name
        //    (case-insensitive), together with the REAL year + class section —
        //    the DB row is the source of truth for both (the AI payload
        //    carries no year field at all).
        if (!student) {
          const { data: matches, error: lookupErr } = await supabase
            .from('students')
            .select('id, year_num, class_section:class_sections(name, year_num)')
            .ilike('full_name', bareName);

          if (lookupErr) {
            console.warn(`[Supabase] Lookup error for "${bareName}":`, lookupErr.message);
            continue;
          }
          if (!matches || matches.length === 0) {
            console.warn(`[Supabase] No student match for "${bareName}" — skipping`);
            continue;
          }

          student = matches[0];
          if (matches.length > 1) {
            // 3a) Same-name disambiguation: the Python payload's student_class
            //     is the enrolled class name, so use it to pick among namesakes.
            //     Still ambiguous (same name AND same class, or no class info)
            //     → warn and skip: guessing would mark the wrong child present.
            const detClass = (det.student_class || '').trim().toLowerCase();
            const byClass = detClass
              ? matches.filter((m) => (m.class_section?.name || '').trim().toLowerCase() === detClass)
              : [];
            if (byClass.length === 1) {
              student = byClass[0];
              console.log(`[Supabase] "${bareName}" matched ${matches.length} students — resolved by class "${det.student_class}"`);
            } else {
              console.warn(
                `[Supabase] Ambiguous name "${bareName}": ${matches.length} students share it` +
                (detClass
                  ? ` and ${byClass.length} match class "${det.student_class}"`
                  : ' and the payload carries no class info') +
                ' — skipping detection'
              );
              continue;
            }
          }
        }

        // 4) Patch the in-memory row the Camera renders with the real
        //     year + class name (it was pushed with nulls above). Match on
        //     the detection identity (UUID when present, else name) so a
        //     namesake's row is never patched with the wrong class.
        const memKey = detectionKey(det);
        const memRow = liveData.attendanceToday.find((r) => r.detKey === memKey);
        if (memRow) {
          memRow.dbStudentId = student.id; // lets GET overlay the DB status
          memRow.year = student.year_num ?? null;
          memRow.class = student.class_section?.name || null;
        }

        // 5) Honest notes label: 'Year N <ClassName>' from the resolved
        //     section, falling back to the POSTed classroom_id, then 'camera'
        //     (the old notes claimed the hardcoded CLASS_1A style id was the
        //     detection source even when it was not a real section).
        const realClassLabel = student.class_section?.name
          ? `Year ${student.class_section.year_num} ${student.class_section.name}`
          : (classroom_id || 'camera');

        // 6) Build date + arrival time — both in LOCAL time. toISOString()
        //    is UTC, which would file pre-8AM MYT detections under yesterday.
        const isoDate = localDateStr(now);                         // YYYY-MM-DD (local)
        const arrivalTime = now.toTimeString().slice(0, 8);        // HH:MM:SS

        // 7) Insert into attendance_records (unique on student_id,date),
        //    first record of the day wins: ON CONFLICT DO NOTHING. A row
        //    that already exists is either a teacher's manual mark (e.g.
        //    'absent' for an MC) or an earlier AI check-in, and a later
        //    sighting must overwrite neither, including after a server
        //    restart has emptied presentToday. Teachers can still change
        //    the record by hand. .select() returns only the inserted row,
        //    so an empty result means "already recorded".
        const { data: inserted, error: upsertErr } = await supabase
          .from('attendance_records')
          .upsert({
            student_id: student.id,
            date: isoDate,
            status,
            arrival_time: arrivalTime,
            marked_by: null, // AI-driven, no human authenticator
            marked_at: now.toISOString(),
            notes: `AI detection from ${realClassLabel}`,
          }, { onConflict: 'student_id,date', ignoreDuplicates: true })
          .select('id');

        if (upsertErr) {
          console.error(`[Supabase] Insert failed for ${bareName}:`, upsertErr.message);
          continue; // skip fanout if the underlying record didn't land
        }
        if (!inserted || inserted.length === 0) {
          // Keep the existing record and do not notify: telling a parent
          // their child was "marked late" when the record still says what
          // the teacher entered would be wrong.
          console.log(`[Supabase] ${bareName} already has a record for ${isoDate}; kept it`);
          continue;
        }
        console.log(`[Supabase] ✓ ${bareName} marked ${status} at ${arrivalTime}`);

        // ── Notification fanout ──────────────────────────────────────────
        // Insert one notification row per recipient (homeroom teacher +
        // each linked parent). Fully isolated in its own try/catch so a
        // fanout failure never affects the attendance write or the loop.
        try {
          const { data: ctx, error: ctxErr } = await supabase
            .from('students')
            .select('full_name, class_section:class_sections(homeroom_teacher_id), parent_links:parent_students(parent_id)')
            .eq('id', student.id)
            .maybeSingle();

          if (ctxErr) {
            console.warn('[notification fanout] context lookup failed:', ctxErr.message);
          } else if (ctx) {
            const recipients = new Set();
            if (ctx.class_section?.homeroom_teacher_id) {
              recipients.add(ctx.class_section.homeroom_teacher_id);
            }
            // User decision 2026-12-27: a camera 'late' mark rings the bell
            // of the homeroom teacher ONLY. The parents get their bell and
            // their email together, at the time the administrator set (the
            // attendance notices module does that). A 'present' mark keeps
            // today's instant bell to the homeroom teacher and the parents.
            if (status === 'present') {
              (ctx.parent_links || []).forEach((link) => {
                if (link.parent_id) recipients.add(link.parent_id);
              });
            }

            if (recipients.size > 0) {
              const title = `${ctx.full_name} marked ${status}`;
              const body = `AI face recognition detected ${ctx.full_name} at ${arrivalTime} on ${isoDate}.`;
              let rows = Array.from(recipients).map((rid) => ({
                recipient_id: rid,
                scope: 'user',
                type: 'attendance',
                title,
                body,
              }));

              // Dedupe guard (#5): the presentToday gate above dies with the
              // server process, so a resubmit after a restart re-fires this
              // fanout for students already notified today. Skip recipients
              // who already have an identical row (same type + title) created
              // today. created_at is timestamptz, so compare against local
              // midnight as ISO — a bare 'YYYY-MM-DD' would mean UTC midnight
              // (08:00 MYT) and miss the early-morning window.
              try {
                const dayStartIso = new Date(
                  now.getFullYear(), now.getMonth(), now.getDate()
                ).toISOString();
                const { data: existing, error: dupErr } = await supabase
                  .from('notifications')
                  .select('recipient_id')
                  .in('recipient_id', Array.from(recipients))
                  .eq('type', 'attendance')
                  .eq('title', title)
                  .gte('created_at', dayStartIso);
                if (dupErr) {
                  // Fail open: a transient lookup error must not suppress a
                  // legitimate notification; a rare duplicate is the lesser
                  // failure and is what this guard normally prevents.
                  console.warn('[notification fanout] dedupe lookup failed, inserting anyway:', dupErr.message);
                } else if (existing && existing.length > 0) {
                  const already = new Set(existing.map((r) => r.recipient_id));
                  rows = rows.filter((r) => !already.has(r.recipient_id));
                }
              } catch (e) {
                console.warn('[notification fanout] dedupe check threw, inserting anyway:', e);
              }

              if (rows.length === 0) {
                console.log('[notification fanout] skipped: identical notification already sent today');
              } else {
                // Never chain .select() onto this insert (keep the default
                // minimal return). A representation return makes PostgREST
                // re-read the new row under notifications_select_for_me,
                // which hides a row addressed to someone else from the
                // inserting staff user; combined RLS semantics then surface
                // a misleading 42501 "new row violates row-level security
                // policy" even though notifications_insert_staff passed.
                // Evidence: .pi/work-reports/ft-phase3-rls.md Finding 3 and
                // ft-rls-suite.mjs assertion 13 (measured with
                // Prefer: return=minimal for this exact reason).
                const { error: nErr } = await supabase.from('notifications').insert(rows);
                if (nErr) {
                  console.warn('[notification fanout] insert failed:', nErr.message);
                }
              }
            }
          }
        } catch (e) {
          console.error('[notification fanout] threw:', e);
        }
      } catch (e) {
        console.error('[Supabase] Unexpected error while persisting detection:', e);
      }
    }
  })();

  // ── Engagement capture (fire-and-forget) ────────────────────────────
  // Runs on EVERY tick, not just first sightings: session percentages are
  // built from continuous emotion samples, so the attendance dedup
  // (presentToday) must not throttle this path. Skipped silently when the
  // payload carries no emotions (legacy Python) or Supabase is off.
  if (detections.some((d) => d && (d.emotion || d.engagement_state))) {
    persistEngagementBatch(detections, classroom_id, localDateStr(new Date()))
      .catch((e) => console.error('[engagement] batch rejected:', e));
  }
});

// GET /api/engagement/summary?date=YYYY-MM-DD — day-level engagement
// summaries for the Dashboard. Staff-only. The server queries with the
// service key, so RLS cannot scope the rows: teachers are filtered by hand
// to the class sections they may touch (teacher_class_ids: homeroom UNION
// taught years, the same rule the database enforces on teacher clients).
// Admins get the whole school for the date.
app.get('/api/engagement/summary', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

  // ?date=YYYY-MM-DD (optional, defaults to today, LOCAL calendar day).
  // A malformed date is a client bug: reject it instead of silently
  // returning today's rows.
  const dateStr = isValidDateStr(req.query.date) ? req.query.date : null;
  if (req.query.date && !dateStr) {
    return res.status(400).json({ error: 'date must be a real date in YYYY-MM-DD form' });
  }
  const day = dateStr || localDateStr(new Date());

  try {
    // class_section_id rides along in the join so teacher rows can be
    // filtered in JS (avoids PostgREST alias-vs-filter ambiguity).
    // year_num rides along on the class section so the redesigned page
    // can label classes "Year 3 Bestari" and filter by year.
    const { data, error } = await supabase
      .from('engagement_summaries')
      .select('student_id, attentive_pct, disengaged_pct, no_face_pct, at_risk, dominant_emotion, student:students(full_name, class_section_id, class_section:class_sections(name, year_num))')
      .eq('date', day);
    if (error) {
      console.error('[engagement] summary query failed:', error.message);
      return res.status(500).json({ error: 'Failed to load engagement summaries' });
    }

    let rows = data || [];

    if (req.actor.role === 'teacher') {
      // Service-key query: resolve the sections this teacher may see, then
      // scope manually (RLS is bypassed by the service key).
      const { data: classIds, error: tcErr } = await supabase
        .rpc('teacher_class_ids', { uid: req.actor.id });
      if (tcErr) {
        console.error('[engagement] teacher_class_ids failed:', tcErr.message);
        return res.status(500).json({ error: 'Failed to resolve teacher classes' });
      }
      const ids = (Array.isArray(classIds) ? classIds : []).filter(Boolean);
      if (ids.length === 0) return res.json([]); // teacher with no sections
      rows = rows.filter((r) => ids.includes(r.student?.class_section_id));
    }

    const summaries = rows.map((row) => ({
      student_id: row.student_id,
      student_name: row.student?.full_name || null,
      class_name: row.student?.class_section?.name || null,
      class_section_id: row.student?.class_section_id ?? null,
      year_num: row.student?.class_section?.year_num ?? null,
      // Response boundary only: DB stores the *_pct columns as 0-1
      // fractions, but the UI renders these keys as 0-100 percentages.
      attentive_pct: Math.round((Number(row.attentive_pct) || 0) * 100),
      disengaged_pct: Math.round((Number(row.disengaged_pct) || 0) * 100),
      no_face_pct: Math.round((Number(row.no_face_pct) || 0) * 100),
      at_risk: row.at_risk,
      dominant_emotion: row.dominant_emotion,
    }));
    return res.json(summaries);
  } catch (e) {
    console.error('[engagement] summary endpoint threw:', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Students whose lazy risk compute failed, keyed `${studentId}|${date}`
// -> expiry ms. GET /api/engagement/risk skips them until the entry
// expires so one broken student is not retried on every page load.
const RISK_BACKFILL_FAIL_TTL_MS = 10 * 60 * 1000;
const riskBackfillFailures = new Map();

function riskBackfillRecentlyFailed(key, now) {
  const until = riskBackfillFailures.get(key);
  if (until === undefined) return false;
  if (until > now) return true;
  riskBackfillFailures.delete(key);
  return false;
}

// GET /api/engagement/risk?date=YYYY-MM-DD: one day's rolling two-week
// risk scores per student (computed by updateRiskScore in the tick
// chain). Staff-only. Same service-key + teacher_class_ids + JS filter
// scoping as /api/engagement/summary: the server queries with the
// service key, so RLS cannot scope the rows. Any student the requester
// may see with an engagement summary that day but no risk row yet is
// scored lazily: sequential, one student at a time, each failure logged,
// skipped and not retried for RISK_BACKFILL_FAIL_TTL_MS.
app.get('/api/engagement/risk', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

  const dateStr = isValidDateStr(req.query.date) ? req.query.date : null;
  if (req.query.date && !dateStr) {
    return res.status(400).json({ error: 'date must be a real date in YYYY-MM-DD form' });
  }
  const day = dateStr || localDateStr(new Date());

  try {
    // Resolve the teacher's sections first so the backfill below only
    // scores students this requester can see. null = admin, unscoped.
    let allowedClassIds = null;
    if (req.actor.role === 'teacher') {
      // Service-key query: resolve the sections this teacher may see,
      // then scope manually (RLS is bypassed by the service key).
      const { data: classIds, error: tcErr } = await supabase
        .rpc('teacher_class_ids', { uid: req.actor.id });
      if (tcErr) {
        console.error('[risk] teacher_class_ids failed:', tcErr.message);
        return res.status(500).json({ error: 'Failed to resolve teacher classes' });
      }
      const ids = (Array.isArray(classIds) ? classIds : []).filter(Boolean);
      if (ids.length === 0) return res.json([]); // teacher with no sections
      allowedClassIds = new Set(ids);
    }
    const inScope = (classSectionId) =>
      allowedClassIds === null || allowedClassIds.has(classSectionId);

    // Score every in-scope student who has an engagement summary for the
    // date but no risk row yet. updateRiskScore writes rows one student
    // at a time during the day, so "any row exists" is not "every row
    // exists". Sequential by design (one query per student). Paged with
    // selectAllRows so schools past 1000 rows are not silently cut off.
    const { data: summaries, error: sumErr } = await selectAllRows(() => supabase
      .from('engagement_summaries')
      .select('student_id, student:students(class_section_id)')
      .eq('date', day)
      .order('id'));
    if (sumErr) {
      console.error('[risk] summary lookup failed:', sumErr.message);
      return res.status(500).json({ error: 'Failed to load engagement summaries' });
    }
    const { data: scored, error: exErr } = await selectAllRows(() => supabase
      .from('engagement_risk_scores')
      .select('student_id')
      .eq('date', day)
      .order('id'));
    if (exErr) {
      console.error('[risk] existing scores query failed:', exErr.message);
      return res.status(500).json({ error: 'Failed to load risk scores' });
    }
    const scoredIds = new Set((scored || []).map((r) => r.student_id));
    const now = Date.now();
    const missingIds = [...new Set((summaries || [])
      .filter((s) => inScope(s.student?.class_section_id))
      .map((s) => s.student_id))]
      .filter((sid) => !scoredIds.has(sid)
        && !riskBackfillRecentlyFailed(`${sid}|${day}`, now));
    for (const sid of missingIds) {
      try {
        await computeRiskForStudent(sid, day);
      } catch (e) {
        riskBackfillFailures.set(`${sid}|${day}`, Date.now() + RISK_BACKFILL_FAIL_TTL_MS);
        console.error(`[risk] lazy compute failed for ${sid}:`, e.message);
      }
    }

    const { data: rows, error } = await selectAllRows(() => supabase
      .from('engagement_risk_scores')
      .select('student_id, risk_score, risk_band, rolling_disengaged, recent_disengaged, trend_slope, student:students(full_name, class_section_id, class_section:class_sections(name, year_num))')
      .eq('date', day)
      .order('id'));
    if (error) {
      console.error('[risk] query failed:', error.message);
      return res.status(500).json({ error: 'Failed to load risk scores' });
    }

    const list = (rows || []).filter((r) => inScope(r.student?.class_section_id));

    // days_of_data is not a stored column: count the student's
    // engagement summaries inside the same 14-day window (one grouped
    // query for the whole response). A count failure only degrades this
    // one field, so it logs instead of failing the endpoint.
    const winStart = new Date(`${day}T00:00:00`);
    winStart.setDate(winStart.getDate() - (RISK_WINDOW_DAYS - 1));
    const { data: winRows, error: winErr } = await selectAllRows(() => supabase
      .from('engagement_summaries')
      .select('student_id')
      .gte('date', localDateStr(winStart))
      .lte('date', day)
      .order('id'));
    const dayCounts = new Map();
    if (winErr) {
      console.error('[risk] window count failed:', winErr.message);
    } else {
      for (const r of winRows || []) {
        dayCounts.set(r.student_id, (dayCounts.get(r.student_id) || 0) + 1);
      }
    }

    const out = list.map((row) => ({
      student_id: row.student_id,
      student_name: row.student?.full_name || null,
      class_name: row.student?.class_section?.name || null,
      class_section_id: row.student?.class_section_id ?? null,
      year_num: row.student?.class_section?.year_num ?? null,
      risk_score: row.risk_score, // null while history is under 3 days
      risk_band: row.risk_band,
      // Response boundary: the DB stores 0-1 fractions and a
      // fraction-per-day slope; the UI gets 0-100 integers and
      // percentage points per day (same conversion as the summary
      // endpoint, where a missing fraction reads as 0).
      rolling_disengaged: Math.round((Number(row.rolling_disengaged) || 0) * 100),
      recent_disengaged: Math.round((Number(row.recent_disengaged) || 0) * 100),
      trend_slope: Math.round((Number(row.trend_slope) || 0) * 1000) / 10,
      days_of_data: dayCounts.get(row.student_id) || 0,
    }));
    return res.json(out);
  } catch (e) {
    console.error('[risk] endpoint threw:', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/engagement/trends?student_id=&days=30: one student's daily
// disengagement line plus their latest risk verdict. Staff-only;
// teachers only their own students (403 otherwise), admins unrestricted.
app.get('/api/engagement/trends', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

  const studentId = typeof req.query.student_id === 'string' ? req.query.student_id.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(studentId)) {
    return res.status(400).json({ error: 'student_id must be a UUID' });
  }

  // days is clamped into 1..90 so a bad client cannot pull an
  // unbounded history dump.
  const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));

  try {
    if (req.actor.role === 'teacher') {
      // Service key bypasses RLS, so the membership check the database
      // would enforce on a teacher client is done by hand here.
      const { data: classIds, error: tcErr } = await supabase
        .rpc('teacher_class_ids', { uid: req.actor.id });
      if (tcErr) {
        console.error('[trends] teacher_class_ids failed:', tcErr.message);
        return res.status(500).json({ error: 'Failed to resolve teacher classes' });
      }
      const ids = (Array.isArray(classIds) ? classIds : []).filter(Boolean);
      const { data: stu, error: sErr } = await supabase
        .from('students')
        .select('class_section_id')
        .eq('id', studentId)
        .maybeSingle();
      if (sErr) {
        console.error('[trends] student lookup failed:', sErr.message);
        return res.status(500).json({ error: 'Failed to load student' });
      }
      if (!stu || !ids.includes(stu.class_section_id)) {
        return res.status(403).json({ error: 'Student not in your classes' });
      }
    }

    const today = localDateStr(new Date());
    const start = new Date(`${today}T00:00:00`);
    start.setDate(start.getDate() - (days - 1));

    const { data: rows, error } = await supabase
      .from('engagement_summaries')
      .select('date, disengaged_pct, at_risk')
      .eq('student_id', studentId)
      .gte('date', localDateStr(start))
      .lte('date', today)
      .order('date', { ascending: true });
    if (error) {
      console.error('[trends] summaries query failed:', error.message);
      return res.status(500).json({ error: 'Failed to load engagement summaries' });
    }

    // Latest verdict: the most recent stored risk row wins. A student
    // with no risk row at all (new to the pipeline) gets today's
    // computed on demand so the panel is never blank while they are
    // actively being sampled. No alert side effects here: the alert
    // belongs to the tick chain only.
    const { data: latestRow } = await supabase
      .from('engagement_risk_scores')
      .select('risk_score, risk_band, trigger_reason')
      .eq('student_id', studentId)
      .order('date', { ascending: false })
      .limit(1)
      .maybeSingle();
    let latest = latestRow || null;
    if (!latest) {
      try {
        latest = await computeRiskForStudent(studentId, today);
      } catch (e) {
        console.error('[trends] on-demand risk compute failed:', e.message);
      }
    }

    return res.json({
      days: (rows || []).map((r) => ({
        date: r.date,
        // 0-1 fraction in the DB, 0-100 integer on the wire (same
        // boundary conversion as the summary endpoint).
        disengaged_pct: Math.round((Number(r.disengaged_pct) || 0) * 100),
        at_risk: r.at_risk,
      })),
      latest: latest
        ? {
            risk_score: latest.risk_score,
            risk_band: latest.risk_band,
            trigger_reason: latest.trigger_reason,
          }
        : null,
    });
  } catch (e) {
    console.error('[trends] endpoint threw:', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ── Engagement analytics (redesign) ────────────────────────────────────────
// Five read-only routes for the redesigned Engagement page (plan item 1).
// Staff-only, same scoping rule as the summary and risk routes above: the
// service key bypasses RLS, so a teacher's rows are narrowed by hand to
// teacher_class_ids (homeroom UNION taught years). The heavy sums live in
// the six SQL helpers of migration 0030 (engagement_* / attendance_*), one
// RPC per concern, so no answer is ever assembled from a 1000-row-capped
// page fetch (plan section 5, fact 12).
//
// Shared validation (plan section 9): date must be a real YYYY-MM-DD;
// year a whole number 1..6 or absent; days clamped to 1..90 (default 14);
// minutes one of 5, 10, 15, 30 (default 5); window 'day' or '14d'
// (default 'day'). Anything else is a 400.

// Resolve the class sections the caller may see for engagement analytics,
// optionally narrowed to one year group. Returns null for "no
// restriction" (staff caller without a year filter), otherwise an array
// of class section ids. An EMPTY array is a real answer, not a
// restriction lift: a teacher with no sections, or a year with no
// sections, sees empty results (never the whole school).
async function resolveEngagementScope(actor, year) {
  if (actor.role === 'teacher') {
    const { data: classIds, error } = await supabase
      .rpc('teacher_class_ids', { uid: actor.id });
    if (error) {
      console.error('[engagement-analytics] teacher_class_ids failed:', error.message);
      throw new Error('Failed to resolve teacher classes');
    }
    const ids = (Array.isArray(classIds) ? classIds : []).filter(Boolean);
    if (ids.length === 0 || year === null) return ids;
    // Narrow the teacher's own sections to the requested year: the year
    // rule is read from class_sections once, in one place.
    const { data: rows, error: yearErr } = await supabase
      .from('class_sections')
      .select('id')
      .in('id', ids)
      .eq('year_num', year);
    if (yearErr) {
      console.error('[engagement-analytics] teacher year lookup failed:', yearErr.message);
      throw new Error('Failed to resolve teacher classes');
    }
    return (rows || []).map((r) => r.id);
  }
  // Admin (any non-teacher staff role): no restriction without a year,
  // otherwise every section of that year.
  if (year === null) return null;
  const { data: rows, error } = await supabase
    .from('class_sections')
    .select('id')
    .eq('year_num', year);
  if (error) {
    console.error('[engagement-analytics] class_sections lookup failed:', error.message);
    throw new Error('Failed to resolve class sections');
  }
  return (rows || []).map((r) => r.id);
}

// Shared query validation for the five routes. fields lists which query
// parameters the route accepts; returns a parsed object, or null after
// sending the 400.
function parseEngagementAnalyticsQuery(req, res, fields) {
  const out = {};
  if (fields.includes('date')) {
    const dateStr = isValidDateStr(req.query.date) ? req.query.date : null;
    if (req.query.date && !dateStr) {
      res.status(400).json({ error: 'date must be a real date in YYYY-MM-DD form' });
      return null;
    }
    out.date = dateStr || localDateStr(new Date());
  }
  if (fields.includes('year')) {
    if (req.query.year !== undefined) {
      const n = Number(req.query.year);
      if (!Number.isInteger(n) || n < 1 || n > 6) {
        res.status(400).json({ error: 'year must be a whole number from 1 to 6' });
        return null;
      }
      out.year = n;
    } else {
      out.year = null;
    }
  }
  if (fields.includes('days')) {
    if (req.query.days !== undefined) {
      if (!/^\d+$/.test(String(req.query.days))) {
        res.status(400).json({ error: 'days must be a whole number (clamped to 1..90)' });
        return null;
      }
      out.days = Math.min(90, Math.max(1, parseInt(req.query.days, 10)));
    } else {
      out.days = 14;
    }
  }
  if (fields.includes('minutes')) {
    if (req.query.minutes !== undefined) {
      if (!['5', '10', '15', '30'].includes(String(req.query.minutes))) {
        res.status(400).json({ error: 'minutes must be one of 5, 10, 15, 30' });
        return null;
      }
      out.minutes = parseInt(req.query.minutes, 10);
    } else {
      out.minutes = 5;
    }
  }
  if (fields.includes('window')) {
    if (req.query.window !== undefined) {
      if (req.query.window !== 'day' && req.query.window !== '14d') {
        res.status(400).json({ error: "window must be 'day' or '14d'" });
        return null;
      }
      out.window = req.query.window;
    } else {
      out.window = 'day';
    }
  }
  return out;
}

// First day of an n-day window ending on dayStr, as YYYY-MM-DD (LOCAL
// calendar math, same as the date helpers above).
function engagementWindowStart(dayStr, days) {
  const start = new Date(`${dayStr}T00:00:00`);
  start.setDate(start.getDate() - (days - 1));
  return localDateStr(start);
}

// The empty result each route returns when the caller's scope is an
// empty class list (a teacher with no sections, or an empty year).
// Shapes differ per route, hence the parameter.
function emptyEngagementAnalytics(shape) {
  if (shape === 'daily') return { days: [] };
  if (shape === 'classes') return { classes: [] };
  if (shape === 'intraday') return { buckets: [], students: [] };
  if (shape === 'emotions') {
    return { emotions: [], no_face_readings: 0, total_readings: 0, students: 0 };
  }
  return { school_days: 0, days: [], students: [] }; // attendance
}

// Feelings that count as attentive. Verbatim from the edge AI's own
// rule (ai-service/edge/face_recognition.py, ATTENTIVE_EMOTIONS), so
// this route can never disagree with what the camera measured. Every
// other stored label counts as disengaged (the model's else-branch).
const ENGAGEMENT_ATTENTIVE_FEELINGS = new Set([
  'focused', 'happy', 'neutral', 'excited', 'serious', 'thinking',
]);

// GET /api/engagement/daily?date=&days=&year= : the attentive share per
// day over an n-day window ending on date. Feeds the 14-day line and
// the small home-page line. A day without summaries gets no row (the
// chart draws a gap, never a zero).
app.get('/api/engagement/daily', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });
  const q = parseEngagementAnalyticsQuery(req, res, ['date', 'days', 'year']);
  if (!q) return;
  try {
    const scope = await resolveEngagementScope(req.actor, q.year);
    if (scope !== null && scope.length === 0) return res.json(emptyEngagementAnalytics('daily'));
    const { data, error } = await supabase.rpc('engagement_summary_rollup', {
      p_from: engagementWindowStart(q.date, q.days),
      p_to: q.date,
      p_class_ids: scope,
      p_group_by: 'date',
    });
    if (error) {
      console.error('[engagement-analytics] daily rollup failed:', error.message);
      return res.status(500).json({ error: 'Failed to load daily engagement' });
    }
    const days = (data || [])
      .map((r) => ({
        date: r.grp_date,
        students: r.students,
        attentive_pct: Math.round(Number(r.attentive_pct) || 0),
        disengaged_pct: Math.round(Number(r.disengaged_pct) || 0),
        no_face_pct: Math.round(Number(r.no_face_pct) || 0),
      }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    return res.json({ days });
  } catch (e) {
    console.error('[engagement-analytics] daily threw:', e.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/engagement/classes?date=&window=&year= : one row per class
// with data, the attentive share for the day (window=day) or averaged
// over the 14 days ending on date (window=14d), longest first.
app.get('/api/engagement/classes', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });
  const q = parseEngagementAnalyticsQuery(req, res, ['date', 'window', 'year']);
  if (!q) return;
  try {
    const scope = await resolveEngagementScope(req.actor, q.year);
    if (scope !== null && scope.length === 0) return res.json(emptyEngagementAnalytics('classes'));
    const { data, error } = await supabase.rpc('engagement_summary_rollup', {
      p_from: q.window === '14d' ? engagementWindowStart(q.date, 14) : q.date,
      p_to: q.date,
      p_class_ids: scope,
      p_group_by: 'class',
    });
    if (error) {
      console.error('[engagement-analytics] class rollup failed:', error.message);
      return res.status(500).json({ error: 'Failed to load class engagement' });
    }
    const classes = (data || [])
      .map((r) => ({
        class_section_id: r.class_section_id,
        year_num: r.year_num,
        name: r.class_name,
        students: r.students,
        attentive_pct: Math.round(Number(r.attentive_pct) || 0),
        disengaged_pct: Math.round(Number(r.disengaged_pct) || 0),
        no_face_pct: Math.round(Number(r.no_face_pct) || 0),
      }))
      .sort((a, b) => b.attentive_pct - a.attentive_pct);
    return res.json({ classes });
  } catch (e) {
    console.error('[engagement-analytics] classes threw:', e.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/engagement/intraday?date=&minutes=&year= : the day timeline.
// Reading counts per step of the day (steps cut in local time by the
// helper), plus the per-student readings list for the day. Steps are
// returned only where the camera saw somebody: gaps stay blank.
app.get('/api/engagement/intraday', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });
  const q = parseEngagementAnalyticsQuery(req, res, ['date', 'minutes', 'year']);
  if (!q) return;
  try {
    const scope = await resolveEngagementScope(req.actor, q.year);
    if (scope !== null && scope.length === 0) return res.json(emptyEngagementAnalytics('intraday'));
    const [bucketRes, studentRes] = await Promise.all([
      supabase.rpc('engagement_intraday_buckets', {
        p_date: q.date, p_minutes: q.minutes, p_class_ids: scope,
      }),
      supabase.rpc('engagement_reading_counts', {
        p_date: q.date, p_class_ids: scope,
      }),
    ]);
    if (bucketRes.error) {
      console.error('[engagement-analytics] intraday buckets failed:', bucketRes.error.message);
      return res.status(500).json({ error: 'Failed to load day timeline' });
    }
    if (studentRes.error) {
      console.error('[engagement-analytics] reading counts failed:', studentRes.error.message);
      return res.status(500).json({ error: 'Failed to load reading counts' });
    }
    const pct = (count, total) =>
      (total > 0 ? Math.round((count / total) * 100) : 0);
    const buckets = (bucketRes.data || []).map((r) => {
      const readings = r.readings || 0;
      return {
        start: r.start_time,
        end: r.end_time,
        students: r.students,
        readings,
        attentive_pct: pct(r.attentive, readings),
        disengaged_pct: pct(r.disengaged, readings),
        no_face_pct: pct(r.no_face, readings),
      };
    });
    const students = (studentRes.data || []).map((r) => ({
      student_id: r.student_id,
      readings: r.readings,
    }));
    return res.json({ buckets, students });
  } catch (e) {
    console.error('[engagement-analytics] intraday threw:', e.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/engagement/emotions?date=&year= : the feeling mix for one
// day. Feelings come from the raw records (never from the summaries),
// lowercased by the helper: 'Happy' and 'happy' are one bucket. No_face
// rows are never a feeling (their label is carried, not measured), and
// a NULL emotion (looking away) is not one either; both live in the
// grey slice, which the page derives as total minus the feelings.
app.get('/api/engagement/emotions', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });
  const q = parseEngagementAnalyticsQuery(req, res, ['date', 'year']);
  if (!q) return;
  try {
    const scope = await resolveEngagementScope(req.actor, q.year);
    if (scope !== null && scope.length === 0) return res.json(emptyEngagementAnalytics('emotions'));
    const [emotionRes, studentRes] = await Promise.all([
      supabase.rpc('engagement_emotion_counts', {
        p_date: q.date, p_class_ids: scope,
      }),
      supabase.rpc('engagement_reading_counts', {
        p_date: q.date, p_class_ids: scope,
      }),
    ]);
    if (emotionRes.error) {
      console.error('[engagement-analytics] emotion counts failed:', emotionRes.error.message);
      return res.status(500).json({ error: 'Failed to load feeling mix' });
    }
    if (studentRes.error) {
      console.error('[engagement-analytics] reading counts failed:', studentRes.error.message);
      return res.status(500).json({ error: 'Failed to load reading counts' });
    }
    const perFeeling = new Map();
    let noFaceReadings = 0;
    let totalReadings = 0;
    for (const r of emotionRes.data || []) {
      const n = Number(r.readings) || 0;
      totalReadings += n;
      if (r.state === 'no_face') {
        noFaceReadings += n;
        continue; // carried label, never a measured feeling
      }
      if (!r.feeling) continue; // emotion NULL: looking away, grey slice
      perFeeling.set(r.feeling, (perFeeling.get(r.feeling) || 0) + n);
    }
    const emotions = [...perFeeling.entries()]
      .map(([feeling, readings]) => ({
        feeling,
        group: ENGAGEMENT_ATTENTIVE_FEELINGS.has(feeling) ? 'attentive' : 'disengaged',
        readings,
      }))
      .sort((a, b) => b.readings - a.readings);
    // students: everyone with at least one reading that day (the helper
    // returns one row per student with readings).
    return res.json({
      emotions,
      no_face_readings: noFaceReadings,
      total_readings: totalReadings,
      students: (studentRes.data || []).length,
    });
  } catch (e) {
    console.error('[engagement-analytics] emotions threw:', e.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/engagement/attendance?date=&days=&year= : attendance set
// against attention for the same group over one window. School days are
// days with at least one attendance record in scope; a student who was
// not marked counts as absent. The two sides share one scope, so the
// attendance line and the attentive line cover the same students.
app.get('/api/engagement/attendance', requireStaff, async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });
  const q = parseEngagementAnalyticsQuery(req, res, ['date', 'days', 'year']);
  if (!q) return;
  try {
    const scope = await resolveEngagementScope(req.actor, q.year);
    if (scope !== null && scope.length === 0) return res.json(emptyEngagementAnalytics('attendance'));

    // Feature E: the class picker narrows the whole card to one class. The
    // class must exist, and a class outside the caller's scope answers the
    // empty shape (never another class's data). scope stays null for "all".
    const wantedClass = typeof req.query.class_section_id === 'string'
      ? req.query.class_section_id.trim()
      : '';
    let viewScope = scope;
    if (wantedClass) {
      const exists = await classSectionExists(wantedClass);
      if (exists === null) return res.status(500).json({ error: 'Failed to load attendance' });
      if (exists === false) return res.status(400).json({ error: 'That class does not exist.' });
      if (scope !== null && !scope.includes(wantedClass)) {
        return res.json(emptyEngagementAnalytics('attendance'));
      }
      viewScope = [wantedClass];
    }
    const from = engagementWindowStart(q.date, q.days);
    const [attendRes, dayRes, studentRes] = await Promise.all([
      supabase.rpc('attendance_daily_rollup', {
        p_from: from, p_to: q.date, p_class_ids: viewScope,
      }),
      supabase.rpc('engagement_summary_rollup', {
        p_from: from, p_to: q.date, p_class_ids: viewScope, p_group_by: 'date',
      }),
      supabase.rpc('engagement_attendance_window', {
        p_from: from, p_to: q.date, p_class_ids: viewScope,
      }),
    ]);
    if (attendRes.error) {
      console.error('[engagement-analytics] attendance rollup failed:', attendRes.error.message);
      return res.status(500).json({ error: 'Failed to load attendance' });
    }
    if (dayRes.error) {
      console.error('[engagement-analytics] daily rollup failed:', dayRes.error.message);
      return res.status(500).json({ error: 'Failed to load daily engagement' });
    }
    if (studentRes.error) {
      console.error('[engagement-analytics] attendance window failed:', studentRes.error.message);
      return res.status(500).json({ error: 'Failed to load student window' });
    }
    const schoolDays = (attendRes.data || []).length;
    const engByDate = new Map((dayRes.data || []).map((r) => [r.grp_date, r]));
    const days = (attendRes.data || [])
      .map((r) => {
        const enrolled = r.enrolled || 0;
        const marked = (r.present || 0) + (r.late || 0);
        const eng = engByDate.get(r.grp_date);
        return {
          date: r.grp_date,
          students: enrolled,
          attendance_pct: enrolled > 0 ? Math.round((marked / enrolled) * 100) : null,
          attentive_pct: eng ? Math.round(Number(eng.attentive_pct) || 0) : null,
        };
      })
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    const students = (studentRes.data || []).map((r) => ({
      student_id: r.student_id,
      student_name: r.student_name,
      year_num: r.year_num,
      class_name: r.class_name,
      // A student's attendance rate: (present + late) divided by the
      // school days of the window. No school days at all: no number.
      attendance_pct: schoolDays > 0
        ? Math.round((((r.present || 0) + (r.late || 0)) / schoolDays) * 100)
        : null,
      attentive_pct: (r.attentive_pct === null || r.attentive_pct === undefined)
        ? null
        : Math.round(Number(r.attentive_pct)),
      days_with_data: r.days_with_engagement || 0,
    }));
    return res.json({ school_days: schoolDays, days, students });
  } catch (e) {
    console.error('[engagement-analytics] attendance threw:', e.message);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ── Admin: User Management ───────────────────────────────────────────────────
// Backs the Admin Panel's Add / Edit / Delete user controls. All three require
// the caller to be authenticated AND hold role==='admin'. Every successful
// mutation appends an entry to audit_logs (fire-and-forget).

// GET /api/admin/parents/search?q=... — minimal parent-account picker payload.
// Email addresses are read from Auth Admin; profiles intentionally do not
// contain them. Require an explicit two-character query to avoid exposing the
// full parent directory to clients that do not need it.
app.get('/api/admin/parents/search', requireAdmin, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  if (query.length < 2) return res.json([]);
  try {
    const { data: parents, error: profileError } = await selectAllRows(() => supabase
      .from('profiles')
      .select('id, full_name, phone')
      .eq('role', 'parent')
      .order('id'));
    if (profileError) return res.status(500).json({ error: 'Could not search parent accounts' });
    const parentById = new Map((parents || []).map(parent => [parent.id, parent]));
    const matches = [];
    let page = 1;
    const perPage = 1000;
    while (true) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
      if (error) return res.status(500).json({ error: 'Could not search parent accounts' });
      for (const user of data.users) {
        const profile = parentById.get(user.id);
        if (!profile) continue;
        const email = user.email || '';
        const name = profile.full_name || '';
        if (`${name} ${email}`.toLowerCase().includes(query)) {
          matches.push({ id: user.id, full_name: name, email, phone: profile.phone || '' });
        }
      }
      if (matches.length >= 20 || data.users.length < perPage || page >= 50) break;
      page += 1;
    }
    return res.json(matches.slice(0, 20));
  } catch (e) {
    console.error('[admin/parents/search] failed:', e);
    return res.status(500).json({ error: 'Could not search parent accounts' });
  }
});

// POST /api/admin/students/:studentId/parents — attach an existing parent to
// a student, idempotently. Admin authorization and audit logging stay on the
// backend; the unique pair prevents duplicate guardian links on retries.
app.post('/api/admin/students/:studentId/parents', requireAdmin, async (req, res) => {
  const studentId = req.params.studentId;
  const { parent_id: parentId, relationship } = req.body || {};
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const allowedRelationships = ['mother', 'father', 'guardian', 'other'];
  if (!UUID_RE.test(studentId) || !UUID_RE.test(parentId || '')) {
    return res.status(400).json({ error: 'Valid student and parent IDs are required' });
  }
  if (!allowedRelationships.includes(relationship)) {
    return res.status(400).json({ error: 'Select a valid parent relationship' });
  }
  try {
    const [{ data: student, error: studentError }, { data: parent, error: parentError }] = await Promise.all([
      supabase.from('students').select('id, full_name').eq('id', studentId).maybeSingle(),
      supabase.from('profiles').select('id, role, full_name').eq('id', parentId).maybeSingle(),
    ]);
    if (studentError || parentError) return res.status(500).json({ error: 'Could not verify the student and parent accounts' });
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (!parent || parent.role !== 'parent') return res.status(400).json({ error: 'Selected account is not a parent' });

    const { data: existing, error: existingError } = await supabase
      .from('parent_students').select('parent_id, is_primary')
      .eq('student_id', studentId);
    if (existingError) return res.status(500).json({ error: 'Could not check existing parent links' });
    const current = (existing || []).find(link => link.parent_id === parentId);
    const { error: linkError } = await supabase.from('parent_students').upsert({
      parent_id: parentId,
      student_id: studentId,
      relationship,
      is_primary: current ? current.is_primary : (existing || []).length === 0,
    }, { onConflict: 'parent_id,student_id' });
    if (linkError) return res.status(500).json({ error: 'Parent account was not linked. Retry safely without recreating it.' });

    logAudit(req.actor.id, 'student.parent_link', studentId, {
      student_name: student.full_name, parent_id: parentId, relationship,
      already_linked: Boolean(current),
    });
    return res.json({ success: true, parent_id: parentId, student_id: studentId, already_linked: Boolean(current) });
  } catch (error) {
    console.error('[admin/students parent link] failed:', error);
    return res.status(500).json({ error: 'Could not link the parent account' });
  }
});

// DELETE /api/admin/students/:studentId/parents/:parentId: remove one
// parent_students link. 404 with 'Link not found' when the pair had no row.
app.delete('/api/admin/students/:studentId/parents/:parentId', requireAdmin, async (req, res) => {
  const studentId = req.params.studentId;
  const parentId = req.params.parentId;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(studentId) || !UUID_RE.test(parentId)) {
    return res.status(400).json({ error: 'Valid student and parent IDs are required' });
  }
  try {
    const { data: deleted, error: deleteError } = await supabase
      .from('parent_students')
      .delete()
      .eq('student_id', studentId)
      .eq('parent_id', parentId)
      .select('parent_id');
    if (deleteError) {
      console.error('[admin/students parent unlink] failed:', deleteError);
      return res.status(500).json({ error: 'Could not unlink the parent account' });
    }
    if (!deleted || deleted.length === 0) {
      return res.status(404).json({ error: 'Link not found' });
    }
    logAudit(req.actor.id, 'parent.unlink', studentId, { parent_id: parentId });
    return res.json({ success: true, parent_id: parentId, student_id: studentId });
  } catch (error) {
    console.error('[admin/students parent unlink] failed:', error);
    return res.status(500).json({ error: 'Could not unlink the parent account' });
  }
});

// POST /api/admin/users — create a new user directly (defect S1).
// Body: { email, full_name, role, phone?, password? }
// The old inviteUserByEmail flow failed for every address because no SMTP is
// configured on this project ('Email address ... is invalid'), so the user is
// created directly instead: email confirmed at creation, password set here.
// The password comes from the request body when supplied; otherwise a strong
// random one is generated and returned once (temporary_password) so the admin
// can hand it to the user.
app.post('/api/admin/users', requireAdmin, async (req, res) => {
  const { email, full_name, role, phone, password } = req.body || {};

  if (!email || typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: 'Valid email is required' });
  }
  if (!full_name || typeof full_name !== 'string' || !full_name.trim()) {
    return res.status(400).json({ error: 'full_name is required' });
  }
  if (!role || !VALID_ROLES.includes(role)) {
    return res.status(400).json({ error: `role must be one of ${VALID_ROLES.join(', ')}` });
  }
  if (phone != null && typeof phone !== 'string') {
    return res.status(400).json({ error: 'phone must be a string' });
  }
  // Optional explicit password (Supabase's default minimum is 6 characters);
  // validated here so a weak attempt fails fast with 400 instead of a
  // Supabase error surfacing as 500.
  if (password != null && (typeof password !== 'string' || password.length < 6)) {
    return res.status(400).json({ error: 'password must be a string of at least 6 characters' });
  }

  const cleanEmail = email.trim();
  const cleanName = full_name.trim();
  const initialPassword = password || crypto.randomBytes(18).toString('base64url');

  try {
    const { data: created, error: createErr } = await supabase.auth.admin.createUser({
      email: cleanEmail,
      password: initialPassword,
      // Confirmed at creation: no invite email is ever sent (no SMTP on this
      // project), so the user can sign in with the handed-over password right
      // away.
      email_confirm: true,
      user_metadata: { full_name: cleanName, role },
    });

    if (createErr) {
      const msg = (createErr.message || '').toLowerCase();
      // Supabase surfaces duplicate-email cases via several phrasings — match liberally.
      if (
        msg.includes('already') ||
        msg.includes('registered') ||
        msg.includes('exists') ||
        createErr.status === 422
      ) {
        return res.status(409).json({ error: 'Email already in use' });
      }
      console.error('[admin/users] create failed:', createErr);
      return res.status(500).json({ error: createErr.message || 'Create user failed' });
    }

    const createdUser = created?.user;
    if (!createdUser?.id) {
      return res.status(500).json({ error: 'Create user returned no user' });
    }

    // The handle_new_user trigger has already inserted a profile row. If a phone
    // was supplied, patch it in. Non-fatal if this fails — the user still exists.
    if (phone && phone.trim()) {
      const { error: phoneErr } = await supabase
        .from('profiles')
        .update({ phone: phone.trim() })
        .eq('id', createdUser.id);
      if (phoneErr) {
        console.warn('[admin/users] phone update failed:', phoneErr.message);
      }
    }

    res.status(201).json({
      id: createdUser.id,
      email: createdUser.email || cleanEmail,
      full_name: cleanName,
      role,
      // Echo the generated password back once, only when the server chose it
      // (an admin-supplied password is already known to its owner).
      ...(password ? {} : { temporary_password: initialPassword }),
    });

    logAudit(req.actor.id, 'user.invite', createdUser.id, {
      email: cleanEmail,
      full_name: cleanName,
      role,
    });
  } catch (e) {
    console.error('[admin/users] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/admin/users/:id — update profile fields.
// Body may include any of: full_name, role, phone, avatar_url.
app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const targetId = req.params.id;
  const { full_name, role, phone, avatar_url, email } = req.body || {};

  const updates = {};
  if (full_name !== undefined) {
    if (typeof full_name !== 'string' || !full_name.trim()) {
      return res.status(400).json({ error: 'full_name must be a non-empty string' });
    }
    updates.full_name = full_name.trim();
  }
  if (role !== undefined) {
    if (!VALID_ROLES.includes(role)) {
      return res.status(400).json({ error: `role must be one of ${VALID_ROLES.join(', ')}` });
    }
    // An admin cannot change their own role. requireAdmin means the actor
    // is an admin, so this also guarantees at least one admin always
    // remains: demoting someone else still leaves the actor.
    if (targetId === req.actor.id && role !== 'admin') {
      return res.status(400).json({ error: "Can't change your own role" });
    }
    updates.role = role;
  }
  if (phone !== undefined) {
    if (phone !== null && typeof phone !== 'string') {
      return res.status(400).json({ error: 'phone must be a string or null' });
    }
    updates.phone = phone === null ? null : phone.trim();
  }
  if (avatar_url !== undefined) {
    if (avatar_url !== null && typeof avatar_url !== 'string') {
      return res.status(400).json({ error: 'avatar_url must be a string or null' });
    }
    updates.avatar_url = avatar_url;
  }

  // Email change is handled separately — it lives on auth.users, not profiles.
  // We use the admin API with email_confirm:true so the change takes effect
  // immediately without making the user click a re-confirmation link.
  let newEmail = null;
  if (email !== undefined && email !== null && typeof email === 'string') {
    const trimmed = email.trim();
    if (trimmed && EMAIL_RE.test(trimmed)) {
      newEmail = trimmed;
    } else if (trimmed) {
      return res.status(400).json({ error: 'email is not a valid address' });
    }
  }

  if (Object.keys(updates).length === 0 && !newEmail) {
    return res.status(400).json({ error: 'No updatable fields provided' });
  }

  try {
    // First, update auth.users.email if the email changed.
    if (newEmail) {
      const { data: existing } = await supabase
        .from('profiles')
        .select('id')
        .eq('id', targetId)
        .maybeSingle();
      if (!existing) {
        return res.status(404).json({ error: 'User not found' });
      }
      const { error: emailErr } = await supabase.auth.admin.updateUserById(
        targetId,
        { email: newEmail, email_confirm: true }
      );
      if (emailErr) {
        const msg = (emailErr.message || '').toLowerCase();
        if (msg.includes('already') || msg.includes('duplicate')) {
          return res.status(409).json({ error: 'Email already in use by another account' });
        }
        console.error('[admin/users PATCH email] failed:', emailErr);
        return res.status(500).json({ error: emailErr.message || 'Email update failed' });
      }
    }

    // Now patch profiles for the non-email fields.
    let updatedProfile = null;
    if (Object.keys(updates).length > 0) {
      const { data: updated, error: upErr } = await supabase
        .from('profiles')
        .update(updates)
        .eq('id', targetId)
        .select()
        .maybeSingle();
      if (upErr) {
        console.error('[admin/users PATCH] failed:', upErr);
        return res.status(500).json({ error: upErr.message || 'Update failed' });
      }
      if (!updated) {
        return res.status(404).json({ error: 'User not found' });
      }
      updatedProfile = updated;
    } else {
      // Email-only change — re-read the profile for the response payload.
      const { data } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', targetId)
        .maybeSingle();
      updatedProfile = data;
    }

    res.json({ ...(updatedProfile || {}), email: newEmail || undefined });
    logAudit(req.actor.id, 'user.update', targetId, {
      changes: updates,
      email_changed: newEmail || undefined,
    });
  } catch (e) {
    console.error('[admin/users PATCH] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/admin/users/:id/password: set a new password for any account,
// including the admin's own. Body: { password? }. When the body has no
// password, a strong random one is generated the same way as user creation
// and returned once (temporary_password) so the admin can hand it over.
// The password is never logged server-side.
app.post('/api/admin/users/:id/password', requireAdmin, async (req, res) => {
  const targetId = req.params.id;
  const { password } = req.body || {};

  // Same rule as user creation: Supabase's default minimum is 6 characters.
  if (password != null && (typeof password !== 'string' || password.length < 6)) {
    return res.status(400).json({ error: 'password must be a string of at least 6 characters' });
  }

  const newPassword = password || crypto.randomBytes(18).toString('base64url');

  try {
    const { data: updated, error: updateErr } = await supabase.auth.admin.updateUserById(
      targetId,
      { password: newPassword }
    );
    if (updateErr) {
      const msg = (updateErr.message || '').toLowerCase();
      if (msg.includes('not found') || updateErr.status === 404) {
        return res.status(404).json({ error: 'User not found' });
      }
      console.error('[admin/users password] failed:', updateErr);
      return res.status(500).json({ error: updateErr.message || 'Password reset failed' });
    }

    // Role for the audit entry comes from the profile row; the auth user's
    // metadata is the fallback. Audit failure is fire-and-forget (logAudit).
    const { data: profileRow } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', targetId)
      .maybeSingle();
    const role = profileRow?.role || updated?.user?.user_metadata?.role || null;

    res.json({ temporary_password: newPassword });
    logAudit(req.actor.id, 'user.password_reset', targetId, { role });
  } catch (e) {
    console.error('[admin/users password] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/admin/users/:id/status: deactivate or reactivate a user
// (leaver flow, decision 2026-12-20). Body: { is_active, reassign?, force? }.
// Deactivation keeps every record: attendance, feelings, notes, links.
// Before is_active flips to false, each class whose homeroom teacher is the
// leaver gets its replacement from the reassign map ({ classId: newTeacherId
// or null }; null clears it). With force true and no reassign map the classes
// are simply cleared. Without either, a teacher who still has a class is
// answered 409 so the screen can ask for the replacements first. A new
// homeroom teacher must be an active teacher.
app.patch('/api/admin/users/:id/status', requireAdmin, async (req, res) => {
  const targetId = req.params.id;
  const { is_active, reassign, force } = req.body || {};

  if (typeof is_active !== 'boolean') {
    return res.status(400).json({ error: 'is_active must be a boolean' });
  }
  if (
    reassign !== undefined &&
    (reassign === null || typeof reassign !== 'object' || Array.isArray(reassign))
  ) {
    return res.status(400).json({ error: 'reassign must be an object of classId -> new teacher id or null' });
  }
  if (!is_active && targetId === req.actor.id) {
    return res.status(400).json({ error: "You can't deactivate your own account" });
  }

  try {
    const { data: target, error: targetErr } = await supabase
      .from('profiles')
      .select('id')
      .eq('id', targetId)
      .maybeSingle();
    if (targetErr) return res.status(500).json({ error: targetErr.message });
    if (!target) return res.status(404).json({ error: 'User not found' });

    // Every class the user is currently the homeroom teacher of (a school has
    // far fewer than 1000 classes, so one plain fetch is enough).
    const { data: teacherClasses, error: classesErr } = await supabase
      .from('class_sections')
      .select('id, name, year_num')
      .eq('homeroom_teacher_id', targetId)
      .order('year_num')
      .order('name');
    if (classesErr) return res.status(500).json({ error: classesErr.message });

    if (!is_active && (teacherClasses || []).length > 0 && !reassign && !force) {
      return res.status(409).json({
        error: 'This teacher still has a class',
        classes: (teacherClasses || []).map(c => ({ id: c.id, name: c.name, year_num: c.year_num })),
      });
    }

    // A reassign map must cover every class of the leaver: with an empty or
    // partial map the uncovered classes would keep the leaver as homeroom
    // teacher after deactivation. force true skips this check.
    if (!is_active && reassign && !force) {
      const uncovered = (teacherClasses || []).filter(c => !Object.prototype.hasOwnProperty.call(reassign, c.id));
      if (uncovered.length > 0) {
        return res.status(409).json({
          error: 'This teacher still has a class',
          classes: (teacherClasses || []).map(c => ({ id: c.id, name: c.name, year_num: c.year_num })),
        });
      }
    }

    // Reassignments go first: a class is never left with the leaver as its
    // homeroom teacher once is_active has been flipped.
    if (!is_active && reassign) {
      for (const cls of teacherClasses || []) {
        if (!Object.prototype.hasOwnProperty.call(reassign, cls.id)) continue;
        const newTeacherId = reassign[cls.id];
        if (newTeacherId === null) {
          const { error: clearErr } = await supabase
            .from('class_sections')
            .update({ homeroom_teacher_id: null })
            .eq('id', cls.id);
          if (clearErr) return res.status(500).json({ error: clearErr.message });
        } else {
          if (typeof newTeacherId !== 'string') {
            return res.status(400).json({ error: 'reassign values must be a teacher id or null' });
          }
          // The replacement must be an active teacher.
          const { data: replacement, error: repErr } = await supabase
            .from('profiles')
            .select('id, role, is_active')
            .eq('id', newTeacherId)
            .maybeSingle();
          if (repErr) return res.status(500).json({ error: repErr.message });
          if (!replacement || replacement.role !== 'teacher' || replacement.is_active !== true) {
            return res.status(400).json({ error: 'New homeroom teacher must be an active teacher' });
          }
          const { error: setErr } = await supabase
            .from('class_sections')
            .update({ homeroom_teacher_id: newTeacherId })
            .eq('id', cls.id);
          if (setErr) return res.status(500).json({ error: setErr.message });
        }
      }
    }

    // force true with no reassign map: clear the leaver from every class.
    if (!is_active && !reassign && force === true && (teacherClasses || []).length > 0) {
      const { error: clearErr } = await supabase
        .from('class_sections')
        .update({ homeroom_teacher_id: null })
        .eq('homeroom_teacher_id', targetId);
      if (clearErr) return res.status(500).json({ error: clearErr.message });
    }

    const { data: updated, error: upErr } = await supabase
      .from('profiles')
      .update({ is_active })
      .eq('id', targetId)
      .select('id, is_active')
      .maybeSingle();
    if (upErr) return res.status(500).json({ error: upErr.message });
    if (!updated) return res.status(404).json({ error: 'User not found' });

    res.json({ id: updated.id, is_active: updated.is_active });
    logAudit(req.actor.id, is_active ? 'user.reactivate' : 'user.deactivate', targetId, {
      classes: (teacherClasses || []).map(c => ({ id: c.id, name: c.name, year_num: c.year_num })),
    });
  } catch (e) {
    console.error('[admin/users status] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/admin/users/:id/signout: end a leaver's open session right after
// a deactivation. Body: { access_token? }. The screen of a signed-in admin
// cannot know another user's token, so when it is absent the call is skipped
// ({ signed_out: false }): the session then ends when its token expires or at
// the next blocked sign-in (the 0024 trigger).
app.post('/api/admin/users/:id/signout', requireAdmin, async (req, res) => {
  const { access_token } = req.body || {};
  if (!access_token || typeof access_token !== 'string') {
    return res.json({ signed_out: false });
  }

  try {
    const { error } = await supabase.auth.admin.signOut(access_token);
    if (error) {
      console.error('[admin/users signout] failed:', error);
      return res.status(500).json({ error: error.message || 'Sign out failed' });
    }
    res.json({ signed_out: true });
  } catch (e) {
    console.error('[admin/users signout] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/admin/users/:id — remove an auth user (profile cascades).
app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const targetId = req.params.id;

  if (targetId === req.actor.id) {
    return res.status(400).json({ error: "Can't delete your own account" });
  }

  try {
    const { error: delErr } = await supabase.auth.admin.deleteUser(targetId);
    if (delErr) {
      const msg = (delErr.message || '').toLowerCase();
      if (msg.includes('not found') || delErr.status === 404) {
        return res.status(404).json({ error: 'User not found' });
      }
      console.error('[admin/users DELETE] failed:', delErr);
      return res.status(500).json({ error: delErr.message || 'Delete failed' });
    }

    res.json({ success: true });
    logAudit(req.actor.id, 'user.delete', targetId, {});
  } catch (e) {
    console.error('[admin/users DELETE] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/admin/users/list — returns profiles joined with auth emails.
// Admin only. Used by the Admin Panel's User Management table.
app.get('/api/admin/users/list', requireAdmin, async (req, res) => {
  try {
    // 1. Fetch all profiles
    let { data: profiles, error: pErr } = await selectAllRows(() => supabase
      .from('profiles')
      .select('id, role, full_name, phone, avatar_url, is_active, created_at, updated_at')
      .order('id'));
    if (pErr) {
      // Migration 0024 may not be applied: without the is_active column the
      // select above fails. Retry the same select without is_active and
      // treat every profile as active. Any other error is fatal as before.
      const msg = pErr.message || '';
      if (!(/does not exist/i.test(msg) && /is_active/i.test(msg))) {
        return res.status(500).json({ error: pErr.message });
      }
      const retry = await selectAllRows(() => supabase
        .from('profiles')
        .select('id, role, full_name, phone, avatar_url, created_at, updated_at')
        .order('id'));
      if (retry.error) return res.status(500).json({ error: retry.error.message });
      profiles = retry.data.map(p => ({ ...p, is_active: true }));
    }

    // 2. Page through auth.users via admin API to build an id→email map
    const emailById = new Map();
    let page = 1;
    const perPage = 1000;
    while (true) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
      if (error) return res.status(500).json({ error: error.message });
      for (const u of data.users) emailById.set(u.id, u.email);
      if (data.users.length < perPage) break;
      page += 1;
      if (page > 50) break; // safety: 50,000 users max
    }

    // 3. Children per parent (parent role only): one batched join from
    // parent_students to students and the student's class_section. Display
    // data only, so a lookup failure degrades to an empty list rather than
    // failing the whole user table.
    const parentIds = (profiles || []).filter(p => p.role === 'parent').map(p => p.id);
    const childrenByParent = new Map();
    if (parentIds.length > 0) {
      const { data: links, error: linksErr } = await selectAllRows(() => supabase
        .from('parent_students')
        .select('parent_id, student:students(id, full_name, year_num, class_section:class_sections(name))')
        .in('parent_id', parentIds)
        .order('parent_id')
        .order('student_id'));
      if (linksErr) {
        console.error('[admin/users/list] children lookup failed:', linksErr.message);
      } else {
        for (const link of links || []) {
          const student = link.student;
          if (!student) continue;
          if (!childrenByParent.has(link.parent_id)) childrenByParent.set(link.parent_id, []);
          childrenByParent.get(link.parent_id).push({
            id: student.id,
            full_name: student.full_name,
            year: student.year_num,
            class_name: student.class_section?.name || null,
          });
        }
      }
    }

    // 4. Merge
    const merged = (profiles || []).map(p => ({
      ...p,
      email: emailById.get(p.id) || null,
      ...(p.role === 'parent' ? { children: childrenByParent.get(p.id) || [] } : {}),
    }));
    res.json(merged);
  } catch (e) {
    console.error('[admin/users/list] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── School holidays (migration 0022, package A4) ──────────────────────────
// Dates on which school is closed: the School Calendar page maintains the
// list. Staff read, admin write (the table's RLS policies mirror this split).

// GET /api/school/holidays?from=YYYY-MM-DD&to=YYYY-MM-DD: the holiday list
// ordered by date, with optional inclusive date filters.
app.get('/api/school/holidays', requireStaff, async (req, res) => {
  try {
    let query = supabase
      .from('school_holidays')
      .select('id, holiday_date, name')
      .order('holiday_date', { ascending: true });
    if (req.query.from) query = query.gte('holiday_date', req.query.from);
    if (req.query.to) query = query.lte('holiday_date', req.query.to);
    const { data, error } = await query;
    if (error) throw error;
    res.json(data || []);
  } catch (e) {
    console.error('[school/holidays] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/admin/holidays { holiday_date, name }: add one holiday. Past
// dates are allowed (the page lists them under "Past dates").
app.post('/api/admin/holidays', requireAdmin, async (req, res) => {
  try {
    const holidayDate = typeof req.body?.holiday_date === 'string' ? req.body.holiday_date.trim() : '';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!isValidDateStr(holidayDate)) {
      return res.status(400).json({ error: 'date must be a real date in YYYY-MM-DD form' });
    }
    if (name.length < 1 || name.length > 120) {
      return res.status(400).json({ error: 'Name must be 1 to 120 characters' });
    }
    const { data, error } = await supabase
      .from('school_holidays')
      .insert({ holiday_date: holidayDate, name })
      .select('id, holiday_date, name')
      .single();
    if (error) {
      if (error.code === '23505' || (error.message || '').includes('duplicate key')) {
        return res.status(409).json({ error: 'That date is already a holiday' });
      }
      console.error('[admin/holidays] insert failed:', error);
      return res.status(500).json({ error: 'Server error' });
    }
    res.status(201).json(data);
    logAudit(req.actor.id, 'holiday.add', data.id, { holiday_date: holidayDate });
  } catch (e) {
    console.error('[admin/holidays] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/admin/holidays/:id: remove one holiday.
app.delete('/api/admin/holidays/:id', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('school_holidays')
      .delete()
      .eq('id', req.params.id)
      .select('id, holiday_date, name');
    if (error) {
      console.error('[admin/holidays] delete failed:', error);
      return res.status(500).json({ error: 'Server error' });
    }
    if (!data || data.length === 0) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ success: true });
    logAudit(req.actor.id, 'holiday.remove', data[0].id, { holiday_date: data[0].holiday_date });
  } catch (e) {
    console.error('[admin/holidays] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── School events / announcements (migration 0032, feature J) ─────────────
// The School Calendar page maintains the announcements list. Staff read the
// events straight through RLS in the browser; admin writes run here so the
// class check and the audit trail stay server-side. An event with a
// class_section_id is aimed at that one class; a null one is school-wide.

// True when classSectionId is a uuid of an existing class_sections row,
// false when it is not, null when the lookup itself failed. Shared by the
// announcement write routes.
async function classSectionExists(classSectionId) {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(String(classSectionId || ''))) return false;
  const { data, error } = await supabase
    .from('class_sections')
    .select('id')
    .eq('id', classSectionId)
    .limit(1);
  if (error) {
    console.error('[admin/events] class lookup failed:', error);
    return null;
  }
  return Boolean(data && data.length > 0);
}

// POST /api/admin/events { title, description, event_date, event_type,
// class_section_id? }: add one announcement. class_section_id is optional:
// when present it must be a uuid of an existing class.
app.post('/api/admin/events', requireAdmin, async (req, res) => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const eventType = typeof req.body?.event_type === 'string' ? req.body.event_type.trim() : '';
    const eventDate = typeof req.body?.event_date === 'string' ? req.body.event_date.trim() : '';
    const classSectionId = typeof req.body?.class_section_id === 'string' ? req.body.class_section_id.trim() : '';
    if (title.length < 1 || title.length > 120) {
      return res.status(400).json({ error: 'Title must be 1 to 120 characters' });
    }
    if (!isValidDateStr(eventDate)) {
      return res.status(400).json({ error: 'date must be a real date in YYYY-MM-DD form' });
    }
    if (description.length > 500) {
      return res.status(400).json({ error: 'Description must be 500 characters or fewer' });
    }
    const row = {
      title,
      description: description || null,
      event_date: eventDate,
      event_type: eventType || null,
    };
    if (classSectionId) {
      const classOk = await classSectionExists(classSectionId);
      if (classOk === null) return res.status(500).json({ error: 'Server error' });
      if (!classOk) return res.status(400).json({ error: 'That class does not exist.' });
      row.class_section_id = classSectionId;
    }
    const { data, error } = await supabase
      .from('school_events')
      .insert(row)
      .select('id, title, description, event_date, event_type, class_section_id')
      .single();
    if (error) {
      console.error('[admin/events] insert failed:', error);
      return res.status(500).json({ error: 'Server error' });
    }
    res.status(201).json(data);
    logAudit(req.actor.id, 'event.add', data.id, {
      title,
      event_date: eventDate,
      class_section_id: row.class_section_id || null,
    });
  } catch (e) {
    console.error('[admin/events] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/admin/events/:id { title, description, event_date, event_type,
// class_section_id? }: edit one announcement. Same rules as the create
// route: class_section_id optional, an existing class uuid when present.
app.put('/api/admin/events/:id', requireAdmin, async (req, res) => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const eventType = typeof req.body?.event_type === 'string' ? req.body.event_type.trim() : '';
    const eventDate = typeof req.body?.event_date === 'string' ? req.body.event_date.trim() : '';
    const classSectionId = typeof req.body?.class_section_id === 'string' ? req.body.class_section_id.trim() : '';
    if (title.length < 1 || title.length > 120) {
      return res.status(400).json({ error: 'Title must be 1 to 120 characters' });
    }
    if (!isValidDateStr(eventDate)) {
      return res.status(400).json({ error: 'date must be a real date in YYYY-MM-DD form' });
    }
    if (description.length > 500) {
      return res.status(400).json({ error: 'Description must be 500 characters or fewer' });
    }
    const row = {
      title,
      description: description || null,
      event_date: eventDate,
      event_type: eventType || null,
    };
    if (classSectionId) {
      const classOk = await classSectionExists(classSectionId);
      if (classOk === null) return res.status(500).json({ error: 'Server error' });
      if (!classOk) return res.status(400).json({ error: 'That class does not exist.' });
      row.class_section_id = classSectionId;
    }
    const { data, error } = await supabase
      .from('school_events')
      .update(row)
      .eq('id', req.params.id)
      .select('id, title, description, event_date, event_type, class_section_id');
    if (error) {
      console.error('[admin/events] update failed:', error);
      return res.status(500).json({ error: 'Server error' });
    }
    if (!data || data.length === 0) return res.status(404).json({ error: 'Announcement not found' });
    res.json(data[0]);
    logAudit(req.actor.id, 'event.edit', data[0].id, {
      title,
      event_date: eventDate,
      class_section_id: row.class_section_id || null,
    });
  } catch (e) {
    console.error('[admin/events] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/admin/events/:id: remove one announcement.
app.delete('/api/admin/events/:id', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('school_events')
      .delete()
      .eq('id', req.params.id)
      .select('id, title');
    if (error) {
      console.error('[admin/events] delete failed:', error);
      return res.status(500).json({ error: 'Server error' });
    }
    if (!data || data.length === 0) return res.status(404).json({ error: 'Announcement not found' });
    res.json({ success: true });
    logAudit(req.actor.id, 'event.remove', data[0].id, { title: data[0].title });
  } catch (e) {
    console.error('[admin/events] unexpected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── School Setup (admin) ─────────────────────────────────────────────────
// Payload for the School Setup page: years, class sections with homeroom
// teacher names, subjects and the subject_teachers rows. subject_teachers
// is keyed per YEAR (subject_id + teacher_id + year_num, migration 0001),
// so the rows carry year_num and no class id: a pupil's class is seen by
// every subject teacher of that class's year (teacher_class_ids, migration 0006).
app.get('/api/admin/school-setup', requireAdmin, async (req, res) => {
  try {
    const { data: years, error: yearsErr } = await supabase
      .from('years')
      .select('year_num, label')
      .order('year_num');
    if (yearsErr) return res.status(500).json({ error: yearsErr.message });

    const { data: sections, error: sectionsErr } = await supabase
      .from('class_sections')
      .select('id, year_num, name, homeroom_teacher_id, years(label), profiles(full_name)')
      .order('year_num')
      .order('name');
    if (sectionsErr) return res.status(500).json({ error: sectionsErr.message });

    const { data: subjects, error: subjectsErr } = await supabase
      .from('subjects')
      .select('id, name')
      .order('id');
    if (subjectsErr) return res.status(500).json({ error: subjectsErr.message });

    const { data: subjectTeachers, error: stErr } = await supabase
      .from('subject_teachers')
      .select('subject_id, teacher_id, year_num')
      .order('year_num')
      .order('subject_id');
    if (stErr) return res.status(500).json({ error: stErr.message });

    res.json({
      years: (years || []).map((y) => ({ id: y.year_num, name: y.label })),
      classes: (sections || []).map((c) => ({
        id: c.id,
        year_id: c.year_num,
        year_name: c.years?.label ?? null,
        class_name: c.name,
        homeroom_teacher_id: c.homeroom_teacher_id,
        homeroom_teacher_name: c.profiles?.full_name ?? null,
      })),
      subjects: subjects || [],
      subject_teachers: subjectTeachers || [],
    });
  } catch (e) {
    console.error('[admin/school-setup] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/admin/classes/:classId: set or clear one class's homeroom
// teacher. Body { homeroom_teacher_id, force }: the id is a profiles id or
// null to clear. When the class already has a DIFFERENT homeroom teacher
// and force is not true, answer 409 with the current teacher so the page
// can confirm the replacement before re-sending with force true.
app.patch('/api/admin/classes/:classId', requireAdmin, async (req, res) => {
  const { homeroom_teacher_id, force } = req.body || {};
  if (homeroom_teacher_id !== null && typeof homeroom_teacher_id !== 'string') {
    return res.status(400).json({ error: 'homeroom_teacher_id must be a user id or null' });
  }

  try {
    const { data: section, error: sectionErr } = await supabase
      .from('class_sections')
      .select('id, homeroom_teacher_id, profiles(full_name)')
      .eq('id', req.params.classId)
      .single();
    if (sectionErr || !section) return res.status(404).json({ error: 'Class not found' });

    if (
      section.homeroom_teacher_id &&
      section.homeroom_teacher_id !== homeroom_teacher_id &&
      !force
    ) {
      return res.status(409).json({
        error: 'This class already has a homeroom teacher',
        current: {
          id: section.homeroom_teacher_id,
          full_name: section.profiles?.full_name ?? null,
        },
      });
    }

    const { data: updated, error: updateErr } = await supabase
      .from('class_sections')
      .update({ homeroom_teacher_id: homeroom_teacher_id || null })
      .eq('id', req.params.classId)
      .select('id, year_num, name, color, homeroom_teacher_id, profiles(full_name)')
      .single();
    if (updateErr) return res.status(500).json({ error: updateErr.message });

    logAudit(req.actor.id, 'class.homeroom_update', updated.id, {
      class_name: updated.name,
      year_num: updated.year_num,
      homeroom_teacher_id: updated.homeroom_teacher_id,
    });

    res.json({
      id: updated.id,
      year_num: updated.year_num,
      name: updated.name,
      color: updated.color,
      homeroom_teacher_id: updated.homeroom_teacher_id,
      homeroom_teacher_name: updated.profiles?.full_name ?? null,
    });
  } catch (e) {
    console.error('[admin/classes/:classId] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/admin/years/:yearNum/subjects: add one subject teacher to a
// year. Body { subject_id, teacher_id } inserts the (subject_id,
// teacher_id, year_num) row, which is subject_teachers' real primary key;
// a pair that already exists answers 200 { exists: true } instead of
// failing on the insert.
app.post('/api/admin/years/:yearNum/subjects', requireAdmin, async (req, res) => {
  const { subject_id, teacher_id } = req.body || {};
  const yearNum = Number(req.params.yearNum);
  if (!Number.isInteger(yearNum)) {
    return res.status(400).json({ error: 'yearNum must be an integer' });
  }
  if (!Number.isInteger(subject_id)) {
    return res.status(400).json({ error: 'subject_id must be an integer' });
  }
  if (typeof teacher_id !== 'string' || !teacher_id) {
    return res.status(400).json({ error: 'teacher_id is required' });
  }

  try {
    const { data: year, error: yearErr } = await supabase
      .from('years')
      .select('year_num')
      .eq('year_num', yearNum)
      .single();
    if (yearErr || !year) return res.status(404).json({ error: 'Year not found' });

    const { data: existing, error: existingErr } = await supabase
      .from('subject_teachers')
      .select('subject_id, teacher_id, year_num')
      .eq('year_num', yearNum)
      .eq('subject_id', subject_id)
      .eq('teacher_id', teacher_id)
      .maybeSingle();
    if (existingErr) return res.status(500).json({ error: existingErr.message });
    if (existing) return res.status(200).json({ exists: true });

    const { data: inserted, error: insertErr } = await supabase
      .from('subject_teachers')
      .insert({ subject_id, teacher_id, year_num: yearNum })
      .select('subject_id, teacher_id, year_num')
      .single();
    if (insertErr) return res.status(500).json({ error: insertErr.message });

    logAudit(req.actor.id, 'subject_teacher.add', null, {
      year_num: yearNum,
      subject_id,
      teacher_id,
    });

    res.status(201).json(inserted);
  } catch (e) {
    console.error('[admin/years/:yearNum/subjects] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/admin/years/:yearNum/subjects/:subjectId/:teacherId: remove
// exactly one subject_teachers row (the year, the subject and that teacher).
// 404 when nothing was deleted.
app.delete('/api/admin/years/:yearNum/subjects/:subjectId/:teacherId', requireAdmin, async (req, res) => {
  const yearNum = Number(req.params.yearNum);
  const subjectId = Number(req.params.subjectId);
  if (!Number.isInteger(yearNum) || !Number.isInteger(subjectId)) {
    return res.status(400).json({ error: 'yearNum and subjectId must be integers' });
  }

  try {
    const { data, error } = await supabase
      .from('subject_teachers')
      .delete()
      .eq('year_num', yearNum)
      .eq('subject_id', subjectId)
      .eq('teacher_id', req.params.teacherId)
      .select('subject_id, teacher_id, year_num');
    if (error) return res.status(500).json({ error: error.message });
    if (!data || data.length === 0) {
      return res.status(404).json({ error: 'Subject teacher not found' });
    }

    logAudit(req.actor.id, 'subject_teacher.remove', null, {
      year_num: yearNum,
      subject_id: subjectId,
      teacher_id: req.params.teacherId,
    });

    res.json(data[0]);
  } catch (e) {
    console.error('[admin/years/:yearNum/subjects] delete failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Admin exports (queue item 23) ───────────────────────────────────────────
// Full-data downloads for the admin. Every route is requireAdmin, writes one
// fire-and-forget audit row ('export.run', what was exported and how many
// rows) and streams a file. CSV cells are always quoted with inner quotes
// doubled, and the body starts with a UTF-8 BOM so Excel opens Malay names
// as UTF-8 instead of mojibake.

// One CSV cell: wrap in double quotes and double any quote inside it. Empty
// cells still get their quotes, so Excel never guesses a column type.
function csvCell(value) {
  if (value === null || value === undefined) return '""';
  return `"${String(value).replace(/"/g, '""')}"`;
}

// Header row, then one row per record, CRLF line endings, BOM first.
function csvBody(header, rows) {
  const lines = [header.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return '\uFEFF' + lines.join('\r\n');
}

// GET /api/admin/export/students.csv: every pupil: id, student number, full
// name, gender, date of birth, year, class, parent name, parent phone and
// created_at (columns read from migration 0001). A pupil with several linked
// parents keeps one: the primary link wins, then the lowest parent id so the
// same parent is always exported for namesake-free repeats.
app.get('/api/admin/export/students.csv', requireAdmin, async (req, res) => {
  try {
    const { data: students, error } = await selectAllRows(() => supabase
      .from('students')
      .select('id, student_number, full_name, dob, gender, year_num, class_section:class_sections(name), created_at')
      .order('full_name')
      .order('id'));
    if (error) return res.status(500).json({ error: error.message });

    // student_id -> { full_name, phone } of the first parent link per pupil.
    const { data: links, error: linkErr } = await selectAllRows(() => supabase
      .from('parent_students')
      .select('student_id, is_primary, parent:profiles(full_name, phone)')
      .order('student_id')
      .order('is_primary', { ascending: false })
      .order('parent_id'));
    if (linkErr) return res.status(500).json({ error: linkErr.message });
    const parentByStudent = new Map();
    for (const link of links || []) {
      if (!parentByStudent.has(link.student_id)) {
        parentByStudent.set(link.student_id, link.parent || {});
      }
    }

    const rows = (students || []).map(s => [
      s.id,
      s.student_number,
      s.full_name,
      s.gender,
      s.dob,
      s.year_num,
      s.class_section?.name ?? '',
      parentByStudent.get(s.id)?.full_name ?? '',
      parentByStudent.get(s.id)?.phone ?? '',
      s.created_at,
    ]);

    logAudit(req.actor.id, 'export.run', null, { what: 'students', rows: rows.length });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="pupils.csv"');
    res.send(csvBody(
      ['id', 'student_number', 'full_name', 'gender', 'dob', 'year', 'class', 'parent_name', 'parent_phone', 'created_at'],
      rows,
    ));
  } catch (e) {
    console.error('[admin/export/students.csv] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/admin/export/engagement.csv?from=YYYY-MM-DD&to=YYYY-MM-DD: every
// engagement_record (columns from migration 0008) in the date range, with the
// pupil's name and class joined through students. Capped at 100,000 rows so
// one runaway request cannot pin the process; the range is paged with
// selectAllRows semantics (unique final order column) past the 1000-row API
// cap.
const ENGAGEMENT_EXPORT_CAP = 100000;
app.get('/api/admin/export/engagement.csv', requireAdmin, async (req, res) => {
  try {
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    if (!isValidDateStr(from) || !isValidDateStr(to)) {
      return res.status(400).json({ error: 'from and to must be YYYY-MM-DD dates' });
    }

    const rows = [];
    for (let fromIdx = 0; rows.length < ENGAGEMENT_EXPORT_CAP; fromIdx += SELECT_PAGE_SIZE) {
      const { data, error } = await supabase
        .from('engagement_records')
        .select('student_id, date, detected_at, emotion, engagement_state, confidence, student:students(full_name, class_section:class_sections(name))')
        .gte('date', from)
        .lte('date', to)
        .order('date')
        .order('detected_at')
        .order('id')
        .range(fromIdx, fromIdx + SELECT_PAGE_SIZE - 1);
      if (error) return res.status(500).json({ error: error.message });
      rows.push(...(data || []));
      if (!data || data.length < SELECT_PAGE_SIZE) break;
    }
    const capped = rows.slice(0, ENGAGEMENT_EXPORT_CAP);

    logAudit(req.actor.id, 'export.run', null, { what: 'engagement', rows: capped.length });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="engagement.csv"');
    res.send(csvBody(
      ['student_id', 'full_name', 'class', 'date', 'detected_at', 'emotion', 'engagement_state', 'confidence'],
      capped.map(r => [
        r.student_id,
        r.student?.full_name ?? '',
        r.student?.class_section?.name ?? '',
        r.date,
        r.detected_at,
        r.emotion,
        r.engagement_state,
        r.confidence,
      ]),
    ));
  } catch (e) {
    console.error('[admin/export/engagement.csv] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/admin/export/attendance.csv?from=YYYY-MM-DD&to=YYYY-MM-DD: every
// attendance_record (columns from migrations 0001 and 0005, no created_at)
// in the date range, every class, no row cap (selectAllRows pages past the
// 1000-row API cap over the unique date+student_id order). Both dates are
// optional local dates: a missing end defaults on its own (To to today,
// From to 30 days back), so no dates at all means the last 30 days up to
// today. A record with no marker (marked_by null) is either an AI camera
// check-in (the AI insert stamps notes starting with "AI detection") or an
// automatic absent row from the notices run (notes start the module's
// AUTO_ABSENT_NOTE_PREFIX): the export shows "automatic" for the latter so a
// no-mark-by-time row is not read as a camera check-in. Any other record
// shows the marker's name through the table's only profiles link.
app.get('/api/admin/export/attendance.csv', requireAdmin, async (req, res) => {
  try {
    let from = String(req.query.from || '').trim();
    let to = String(req.query.to || '').trim();
    if ((from && !isValidDateStr(from)) || (to && !isValidDateStr(to))) {
      return res.status(400).json({ error: 'from and to must be YYYY-MM-DD dates' });
    }
    if (from && to && from > to) {
      return res.status(400).json({ error: 'The from date must be on or before the to date.' });
    }

    // Fill each missing end independently, from local date parts so no UTC
    // round-trip shifts the day.
    const now = new Date();
    if (!to) to = localDateStr(now);
    if (!from) {
      from = localDateStr(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30));
    }

    const { data: records, error } = await selectAllRows(() => supabase
      .from('attendance_records')
      .select('student_id, date, status, arrival_time, marked_by, notes, student:students(full_name, student_number, year_num, class_section:class_sections(name)), marker:profiles(full_name)')
      .gte('date', from)
      .lte('date', to)
      .order('date')
      .order('student_id'));
    if (error) return res.status(500).json({ error: error.message });

    // File order: date, then year, class, pupil name.
    const sorted = (records || []).slice().sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      const yearA = a.student?.year_num ?? 0;
      const yearB = b.student?.year_num ?? 0;
      if (yearA !== yearB) return yearA - yearB;
      const classA = a.student?.class_section?.name ?? '';
      const classB = b.student?.class_section?.name ?? '';
      if (classA !== classB) return classA.localeCompare(classB);
      return (a.student?.full_name ?? '').localeCompare(b.student?.full_name ?? '');
    });

    logAudit(req.actor.id, 'export.run', null, { what: 'attendance', rows: sorted.length });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="attendance.csv"');
    res.send(csvBody(
      ['date', 'full_name', 'student_number', 'year', 'class', 'status', 'arrival_time', 'marked_by', 'notes'],
      sorted.map(r => [
        r.date,
        r.student?.full_name ?? '',
        r.student?.student_number ?? '',
        r.student?.year_num ?? '',
        r.student?.class_section?.name ?? '',
        r.status,
        r.arrival_time ?? '',
        r.marker?.full_name
          || ((r.notes ?? '').startsWith(attendanceNotices.AUTO_ABSENT_NOTE_PREFIX) ? 'automatic' : 'camera'),
        r.notes ?? '',
      ]),
    ));
  } catch (e) {
    console.error('[admin/export/attendance.csv] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/admin/export/faces: the enrolled-faces file itself
// (ai-service/edge/enrolled_students.json, see ENROLLED_DB_PATH and its
// AI_TEST_MODE override) sent as an attachment. It holds face vectors, so
// requireAdmin is mandatory and the bytes go out exactly as they sit on disk:
// no reformatting, no trimming.
app.get('/api/admin/export/faces', requireAdmin, (req, res) => {
  try {
    let raw;
    try {
      raw = fs.readFileSync(enrolledDbPath(), 'utf-8');
    } catch (readErr) {
      console.error('[admin/export/faces] read failed:', readErr);
      return res.status(500).json({ error: 'Failed to read enrolled_students.json' });
    }
    // rows = how many pupils the file currently enrols (null when the JSON
    // cannot be parsed; the file still downloads untouched).
    let rowCount = null;
    try {
      rowCount = (JSON.parse(raw).students || []).length;
    } catch (_) { /* keep null */ }

    logAudit(req.actor.id, 'export.run', null, { what: 'faces', rows: rowCount });

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="enrolled-students.json"');
    res.send(raw);
  } catch (e) {
    console.error('[admin/export/faces] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Audit trail (S3): /api/admin/audit-logs and its CSV export ----------
// Asia/Kuala_Lumpur is a fixed UTC+8 offset with no DST, so shifting an
// instant 8 hours forward and reading it as UTC gives the Malaysian wall
// clock. The from/to window below is therefore a range of Malaysian
// calendar days, matching how the page presents the times.

// Today's date (YYYY-MM-DD) in Malaysia time.
function malaysiaToday() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// A YYYY-MM-DD date shifted by n days (UTC arithmetic, no DST to hit).
function shiftDate(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// A created_at instant as "YYYY-MM-DD HH:MM:SS" in Malaysia time, for CSV.
function auditCsvStamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? '');
  const my = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  return `${my.toISOString().slice(0, 10)} ${my.toISOString().slice(11, 19)}`;
}

const AUDIT_TYPES = ['all', 'system', 'user', 'attendance'];
const AUDIT_PER_PAGE_DEFAULT = 50;
const AUDIT_PER_PAGE_MAX = 200;
const AUDIT_EXPORT_CAP = 10000;
const AUDIT_SELECT = 'id, created_at, actor_id, action, target_type, target_id, metadata, actor:profiles(full_name)';

// Parse the audit-log query parameters shared by the list and export
// routes. Everything is optional: from/to (YYYY-MM-DD, inclusive, default
// the last 30 days), actor (a profile id), q (case-insensitive text on the
// action or the actor's name), type (a tab of the Logs view) and page
// (1-based) / per_page (default 50, max 200). Answers 400 and returns null
// when input is bad; otherwise returns the parsed filters, with actorIds
// filled in when q matches profile names.
async function resolveAuditFilters(req, res) {
  const from = typeof req.query.from === 'string' && req.query.from ? req.query.from : shiftDate(malaysiaToday(), -29);
  const to = typeof req.query.to === 'string' && req.query.to ? req.query.to : malaysiaToday();
  if (!isValidDateStr(from) || !isValidDateStr(to)) {
    res.status(400).json({ error: 'from and to must be YYYY-MM-DD dates' });
    return null;
  }

  const actor = typeof req.query.actor === 'string' ? req.query.actor.trim() : '';
  if (actor && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actor)) {
    res.status(400).json({ error: 'actor must be a profile id' });
    return null;
  }

  const type = typeof req.query.type === 'string' && req.query.type ? req.query.type : 'all';
  if (!AUDIT_TYPES.includes(type)) {
    res.status(400).json({ error: 'type must be one of all, system, user, attendance' });
    return null;
  }

  // PostgREST's or= treats commas and parentheses as syntax and * and % as
  // wildcards, so strip them from a search term before it goes into an
  // ilike pattern.
  const q = typeof req.query.q === 'string' ? req.query.q.trim().replace(/[,()\\%*]/g, '') : '';

  let actorIds = [];
  if (q) {
    // q also matches the actor's name: resolve the matching profile ids
    // first so the main query can stay a single PostgREST filter set.
    const { data: named, error: namedErr } = await supabase
      .from('profiles')
      .select('id')
      .ilike('full_name', `%${q}%`);
    if (namedErr) {
      console.error('[admin/audit-logs] actor name lookup failed:', namedErr);
      res.status(500).json({ error: namedErr.message });
      return null;
    }
    actorIds = (named || []).map(p => p.id);
  }

  let page = Number(req.query.page);
  if (!Number.isInteger(page) || page < 1) page = 1;
  let perPage = Number(req.query.per_page);
  if (!Number.isInteger(perPage) || perPage < 1) perPage = AUDIT_PER_PAGE_DEFAULT;
  if (perPage > AUDIT_PER_PAGE_MAX) perPage = AUDIT_PER_PAGE_MAX;

  return { from, to, actor: actor || null, q, actorIds, type, page, perPage };
}

// One filtered audit_logs query for the list and export routes, newest
// first, with the id as tie-break so rows sharing a created_at cannot
// shuffle between pages. The type tab mirrors the AdminPanel Logs filter:
// a row matches when its target_type names the tab, or when it has no
// target_type and its action prefix does (browser-written rows have no
// target_type, and their actions start with 'attendance.').
function buildAuditLogQuery(filters, withCount) {
  let query = supabase
    .from('audit_logs')
    .select(AUDIT_SELECT, withCount ? { count: 'exact' } : undefined)
    .gte('created_at', `${filters.from}T00:00:00+08:00`)
    .lt('created_at', `${shiftDate(filters.to, 1)}T00:00:00+08:00`)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false });
  if (filters.actor) query = query.eq('actor_id', filters.actor);
  if (filters.q) {
    const ids = filters.actorIds.length ? `,actor_id.in.(${filters.actorIds.join(',')})` : '';
    query = query.or(`action.ilike.*${filters.q}*${ids}`);
  }
  if (filters.type !== 'all') {
    query = query.or(`target_type.ilike.${filters.type},and(target_type.is.null,action.ilike.${filters.type}.*)`);
  }
  return query;
}

// GET /api/admin/audit-logs: one page of the audit trail, newest first.
// Optional query parameters: from, to, actor, q, type, page (1-based) and
// per_page (default 50, max 200). Answer: { rows: [{ id, created_at,
// actor_id, actor_name, action, target_type, target_id, metadata }],
// total, page, per_page }.
app.get('/api/admin/audit-logs', requireAdmin, async (req, res) => {
  const filters = await resolveAuditFilters(req, res);
  if (!filters) return;

  try {
    const { data, error, count } = await buildAuditLogQuery(filters, true)
      .range((filters.page - 1) * filters.perPage, filters.page * filters.perPage - 1);
    if (error) return res.status(500).json({ error: error.message });

    const rows = (data || []).map(row => ({
      id: row.id,
      created_at: row.created_at,
      actor_id: row.actor_id,
      actor_name: row.actor?.full_name ?? null,
      action: row.action,
      target_type: row.target_type,
      target_id: row.target_id,
      metadata: row.metadata,
    }));
    res.json({ rows, total: count ?? rows.length, page: filters.page, per_page: filters.perPage });
  } catch (e) {
    console.error('[admin/audit-logs] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/admin/audit-logs/export: the same filters, every row up to
// 10,000, as a CSV download with columns created_at (Malaysia time),
// actor_name, action, target_type, target_id and metadata (JSON in one
// cell, quotes doubled by csvCell).
app.get('/api/admin/audit-logs/export', requireAdmin, async (req, res) => {
  const filters = await resolveAuditFilters(req, res);
  if (!filters) return;

  try {
    const rows = [];
    for (let from = 0; rows.length < AUDIT_EXPORT_CAP; from += SELECT_PAGE_SIZE) {
      const { data, error } = await buildAuditLogQuery(filters, false)
        .range(from, from + SELECT_PAGE_SIZE - 1);
      if (error) return res.status(500).json({ error: error.message });
      rows.push(...(data || []));
      if (!data || data.length < SELECT_PAGE_SIZE) break;
    }
    const capped = rows.slice(0, AUDIT_EXPORT_CAP);

    logAudit(req.actor.id, 'export.run', null, { what: 'audit-logs', rows: capped.length });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
    res.send(csvBody(
      ['created_at', 'actor_name', 'action', 'target_type', 'target_id', 'metadata'],
      capped.map(r => [
        auditCsvStamp(r.created_at),
        r.actor?.full_name ?? '',
        r.action,
        r.target_type,
        r.target_id,
        JSON.stringify(r.metadata ?? {}),
      ]),
    ));
  } catch (e) {
    console.error('[admin/audit-logs/export] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Consent overview (S2): queue items 21 and 24 ------------------------
// One status word per pupil from ALL of the pupil's biometric_consents rows,
// newest created_at first (migration 0003 keeps every answer, and the parent
// portal revokes the older rows before inserting the new decision):
//   pending   = no consent row at all (the parent has not answered yet; a
//               recorded "no" is an answer, so it is never pending)
//   granted   = the newest row is a yes that is not revoked
//   withdrawn = the newest row is a yes whose revoked_at is set, or a "no"
//               recorded after an earlier yes (the withdrawal date shown is
//               that yes's revoked_at)
//   refused   = the parent answered no and never yes
// The four words partition every pupil, so the counts add up to the roll.
function classifyConsent(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { status: 'pending', policy_version: null, decided_at: null, revoked_at: null };
  }
  const latest = rows[rows.length - 1];
  const latestYes = [...rows].reverse().find((row) => row.granted === true);
  const base = { policy_version: latest.policy_version ?? null, decided_at: latest.created_at ?? null };
  if (latest.granted === true) {
    return { ...base, status: latest.revoked_at ? 'withdrawn' : 'granted', revoked_at: latest.revoked_at ?? null };
  }
  if (latestYes) {
    return { ...base, status: 'withdrawn', revoked_at: latestYes.revoked_at ?? null };
  }
  return { ...base, status: 'refused', revoked_at: null };
}

// GET /api/admin/consents: the admin's consent chase list, four lists split
// from the same classifyConsent word as before: granted (a yes that is not
// revoked, with decided_at = the date of that yes), refused (a no and never a
// yes, with decided_at), withdrawn (a yes that was revoked or a no after an
// earlier yes, with decided_at and revoked_at = the withdrawal date), and
// pending (no answer at all, so no dates). Every item carries the linked
// parent's name and phone (one parent per pupil: primary link first, then the
// lowest parent id, the same pick as the pupils export, so both screens name
// the same parent). counts repeats the four list lengths.
app.get('/api/admin/consents', requireAdmin, async (req, res) => {
  try {
    const [studentRes, consentRes, linkRes] = await Promise.all([
      selectAllRows(() => supabase
        .from('students')
        .select('id, full_name, year_num, class_section:class_sections(name)')
        .order('id')),
      selectAllRows(() => supabase
        .from('biometric_consents')
        .select('student_id, granted, revoked_at, policy_version, created_at')
        .order('created_at')
        .order('id')),
      selectAllRows(() => supabase
        .from('parent_students')
        .select('student_id, parent_id, is_primary, parent:profiles(full_name, phone)')
        .order('student_id')
        .order('is_primary', { ascending: false })
        .order('parent_id')),
    ]);
    if (studentRes.error) return res.status(500).json({ error: studentRes.error.message });
    if (consentRes.error) return res.status(500).json({ error: consentRes.error.message });
    if (linkRes.error) return res.status(500).json({ error: linkRes.error.message });

    // student_id -> that pupil's consent rows, oldest first (the query
    // already orders by created_at then id, and selectAllRows preserves it).
    const rowsByStudent = new Map();
    for (const row of consentRes.data || []) {
      const list = rowsByStudent.get(row.student_id);
      if (list) list.push(row);
      else rowsByStudent.set(row.student_id, [row]);
    }
    const parentByStudent = new Map();
    for (const link of linkRes.data || []) {
      if (!parentByStudent.has(link.student_id)) {
        parentByStudent.set(link.student_id, {
          parent_id: link.parent_id ?? null,
          full_name: link.parent?.full_name ?? null,
          phone: link.parent?.phone ?? null,
        });
      }
    }

    const granted = [];
    const refused = [];
    const withdrawn = [];
    const pending = [];
    const counts = { granted: 0, refused: 0, withdrawn: 0, pending: 0 };
    for (const student of studentRes.data || []) {
      const verdict = classifyConsent(rowsByStudent.get(student.id));
      counts[verdict.status] += 1;
      const parent = parentByStudent.get(student.id)
        || { parent_id: null, full_name: null, phone: null };
      // One base shape for every list; decided_at rides along once the parent
      // has answered and revoked_at only where a yes was taken back.
      const base = {
        student_id: student.id,
        full_name: student.full_name,
        year_num: student.year_num,
        class_name: student.class_section?.name ?? null,
        parent_id: parent.parent_id,
        parent_name: parent.full_name,
        parent_phone: parent.phone,
      };
      if (verdict.status === 'pending') {
        pending.push(base);
      } else if (verdict.status === 'granted') {
        granted.push({ ...base, decided_at: verdict.decided_at });
      } else if (verdict.status === 'refused') {
        refused.push({ ...base, decided_at: verdict.decided_at });
      } else {
        withdrawn.push({ ...base, decided_at: verdict.decided_at, revoked_at: verdict.revoked_at });
      }
    }
    // Every list orders year, class, name (one key for all four tables).
    const byYearClassName = (a, b) => (a.year_num - b.year_num)
      || String(a.class_name ?? '').localeCompare(String(b.class_name ?? ''))
      || String(a.full_name ?? '').localeCompare(String(b.full_name ?? ''));
    granted.sort(byYearClassName);
    refused.sort(byYearClassName);
    withdrawn.sort(byYearClassName);
    pending.sort(byYearClassName);

    res.json({ granted, refused, withdrawn, pending, counts });
  } catch (e) {
    console.error('[admin/consents] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/admin/students/:studentId/consent-status: the four-word status for
// one pupil. decided_at and policy_version come from the pupil's newest
// consent row (both null while pending); revoked_at is the withdrawal date
// the overview list shows for the same pupil.
app.get('/api/admin/students/:studentId/consent-status', requireAdmin, async (req, res) => {
  const studentId = req.params.studentId;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(studentId)) {
    return res.status(400).json({ error: 'Valid student ID is required' });
  }
  try {
    const { data: rows, error } = await supabase
      .from('biometric_consents')
      .select('granted, revoked_at, policy_version, created_at')
      .eq('student_id', studentId)
      .order('created_at')
      .order('id');
    if (error) return res.status(500).json({ error: error.message });
    res.json(classifyConsent(rows || []));
  } catch (e) {
    console.error('[admin/consent-status] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/student-photos/links: mint one-hour signed URLs for pupil
// photos. students.photo_url stores the private bucket path
// ("student-photos/<id>.jpg"), which a browser <img> cannot load directly;
// the service-role client below is the only holder of signing power, so the
// signed links never leave the server. Staff only: parents do not get pupil
// photos through this route. Body: { ids: [uuid, ...] } (at most 200).
// Per-file errors are skipped (id listed in "missing"), never failing the
// whole answer.
app.post('/api/student-photos/links', requireStaff, async (req, res) => {
  try {
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (rawIds.length > 200) {
      return res.status(400).json({ error: 'At most 200 student ids per request' });
    }
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const uniqueIds = [...new Set(rawIds)];
    const ids = uniqueIds.filter(id => typeof id === 'string' && UUID_RE.test(id));
    const missing = uniqueIds.filter(id => !ids.includes(id));
    if (ids.length === 0) {
      return res.json({ links: {}, missing });
    }
    const { data: rows, error } = await supabase
      .from('students')
      .select('id, photo_url')
      .in('id', ids);
    if (error) {
      console.error('[student-photos/links] students lookup failed:', error);
      return res.status(500).json({ error: error.message });
    }
    const rowsById = new Map((rows || []).map(row => [row.id, row]));
    const links = {};
    for (const id of ids) {
      const path = rowsById.get(id)?.photo_url;
      if (!path) {
        missing.push(id);
        continue;
      }
      try {
        const { data: signed, error: signError } = await supabase.storage
          .from('student-photos')
          .createSignedUrl(path, 3600);
        if (signError || !signed?.signedUrl) {
          console.warn(`[student-photos/links] sign failed for ${id}:`, signError?.message || 'no url');
          missing.push(id);
          continue;
        }
        links[id] = signed.signedUrl;
      } catch (e) {
        console.warn(`[student-photos/links] sign threw for ${id}:`, e);
        missing.push(id);
      }
    }
    res.json({ links, missing });
  } catch (e) {
    console.error('[student-photos/links] failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Email sending mode for the admin panel: "brevo" when BREVO_API_KEY is
// set, "smtp" when only GMAIL_APP_PASSWORD is set, "dry" when neither (the
// notices log the emails instead of sending). It reports the mode only; no
// value, address or password ever leaves the server.
app.get('/api/notices/mode', requireAdmin, (req, res) => {
  res.json({ mode: process.env.BREVO_API_KEY ? 'brevo' : process.env.GMAIL_APP_PASSWORD ? 'smtp' : 'dry' });
});

// ── AI Process Management ────────────────────────────────────────────────
// Lets the Live Camera page start/stop the Python face-recognition service
// without dropping to a terminal. The state reported here is "is THIS Express
// process supervising a Python child?" — distinct from /api/health which only
// reports whether Python has POSTed detections recently.

// GET /api/ai/process — current process supervision state. Staff-only: the
// Camera page sends the signed-in user's JWT; the mutating endpoints below
// are gated more tightly still.
// If our own child is gone but port 5174 is still occupied, Python survived a
// server restart (orphan) — report running:true with an explanatory note so
// the UI can offer the force-kill endpoint instead of a dead "Start" button.
// The previous poll's answer signature (measurement round W25, 2026-12-21):
// a poll logs only when its answer differs from this, so the log shows the
// state changes (running flip, streamReady flip) with millisecond stamps
// instead of one line per 500 ms poll.
let aiProcessAnswerSig = '';
app.get('/api/ai/process', requireStaff, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const processSnapshot = aiProcess;
  // A standby child (contract 2026-12-21) is alive BY DESIGN with the camera
  // closed: while it WAITS, report running false with standby true, so the
  // page shows AI Offline and may show "Camera ready". It must never reach
  // the orphan hunt below: the child holds the stream port on purpose. The
  // short-circuit applies ONLY while the standby child's camera is closed
  // (aiCameraRunning false): with the camera open the route takes the
  // ordinary path (running true, a real stream probe, the child's pid) so
  // the page mounts the stream exactly as for a non-standby program (live
  // walk 2026-12-21: the short-circuit kept the page Offline while the
  // camera fed at 30 fps).
  const standbyChild = !!(processSnapshot && processSnapshot.exitCode === null && standbyState.standby);
  const standbyWaiting = standbyChild && !aiCameraRunning(processSnapshot);
  // A camera program that announced its own end (a "[CAMERA_ERROR] " line) is
  // leaving even while the dying process still lingers on the list: report
  // running false from the moment of the line, so the page shows the sentence
  // instead of a live start, and our own leaving child is never mistaken for
  // an orphan holding the stream port. A standby child never leaves after
  // the line (it goes back to "[STANDBY] ready"), so the leaving report is
  // for a normal child only.
  const leavingAfterCameraError = !!(processSnapshot && processSnapshot.exitCode === null && aiCameraError) && !standbyWaiting;
  const running = !!(processSnapshot && processSnapshot.exitCode === null) && !leavingAfterCameraError && !standbyWaiting;
  // Measurement round W25 (2026-12-21): log an answer only when it differs
  // from the previous poll's answer (a state change, not per poll). While
  // running is false the reason names the condition that kept it false, so
  // the click-to-open-line gap can be read straight from the log.
  const noteAnswer = (logged) => {
    const sig = `running=${logged.running} streamReady=${logged.streamReady} orphan=${logged.orphan}`;
    if (sig === aiProcessAnswerSig) return;
    aiProcessAnswerSig = sig;
    console.log(`${aiStamp()} [AI] /api/ai/process answer: ${sig} (${logged.reason})`);
  };
  const falseReason = standbyWaiting
    ? 'the standby program has not reported its camera open yet (this short-circuit waits for the [STANDBY] camera open line)'
    : leavingAfterCameraError
      ? 'the camera program announced its own end'
      : 'no live child process';
  const settings = await getAppSettings(); // cached, fail-safe defaults
  const baseState = {
    startedAt: aiStartedAt,
    lastExitCode: aiLastExitCode,
    lastExitAt: aiLastExitAt,
    lastError: aiLastError,
    // The camera retry cycle truth (defect D7): true from a scheduled retry
    // until the cycle ends (camera open, retries used up, or a stop/start
    // cancels it), so the Camera page keeps the opening state while we retry.
    cameraRetrying: aiCameraRetrying,
    // True while the camera from a just-ended camera program is still
    // releasing (the release watch is polling the real process list): the
    // Camera page shows the true sentence instead of a start that would hang.
    cameraReleasing: !cameraRelease.state().free,
    // Standby (contract 2026-12-21): true while our supervised child is a
    // standby program, waiting with the camera closed or running with it
    // open (the running case is reported by the ordinary path below).
    standby: standbyChild,
    // Crash auto-restart state: the admin toggle plus how many auto-restart
    // attempts still count against the circuit breaker's rolling window.
    autorestart_enabled: !!settings.autorestart_ai,
    autorestarts_recent: recentAutoRestartCount(),
  };
  if (standbyWaiting) {
    noteAnswer({ running: false, streamReady: false, orphan: false, reason: falseReason });
    return res.json({ running: false, streamReady: false, orphan: false, pid: null, ...baseState });
  }
  if (leavingAfterCameraError) {
    // Same shape as the plain not-running answer: no live process and no
    // orphan hunt, because the leaving child is ours, not a foreign one.
    noteAnswer({ running: false, streamReady: false, orphan: false, reason: falseReason });
    return res.json({ running: false, streamReady: false, orphan: false, pid: null, ...baseState });
  }
  if (running) {
    const pid = processSnapshot.pid;
    const streamReady = await probeMjpegStream({ port: AI_PORT });
    // The child may have exited while the bounded readiness probe was waiting.
    const stillRunning = !!(aiProcess && aiProcess.pid === pid && aiProcess.exitCode === null);
    noteAnswer({ running: stillRunning, streamReady: stillRunning && streamReady, orphan: false, reason: 'the camera program is running; streamReady is the probe\'s own real first stream byte' });
    return res.json({ running: stillRunning, streamReady: stillRunning && streamReady, orphan: false, pid: stillRunning ? pid : null, ...baseState });
  }
  // No supervised child — is an orphan holding the AI stream port?
  findPortPid(AI_PORT, async (portPid) => {
    if (portPid) {
      const streamReady = await probeMjpegStream({ port: AI_PORT });
      noteAnswer({ running: true, streamReady, orphan: true, reason: 'an orphaned camera program holds the stream port' });
      return res.json({
        running: true,
        streamReady,
        orphan: true,
        pid: portPid,
        ...baseState,
        note: `Port ${AI_PORT} is held by PID ${portPid} from a previous server run (orphaned AI process). Use DELETE /api/ai/process to kill it.`,
      });
    }
    noteAnswer({ running: false, streamReady: false, orphan: false, reason: 'no live child process and no orphan holds the stream port' });
    return res.json({ running: false, streamReady: false, orphan: false, pid: null, ...baseState });
  });
});

// GET /api/ai/enrolled — list face-enrollment status (read from enrolled_students.json)
// Returns: { enrolled: [{ name, class, enrolled_at, student_uuid }, ...] }
// student_uuid is null for legacy name-only entries.
// Staff-only (admin/teacher): biometric enrollment status should
// not be world-readable now that the frontend hooks send the JWT anyway.
// Camera stream pass-key (hosting work, 2026-12-17): the live picture is published to the
// internet through a tunnel, so the stream handler admits only a request that carries a
// fresh signature. The key lives 120 seconds; the camera page asks for a new one before
// it mounts the picture. Fails closed: without the secret no key is issued.
const STREAM_TICKET_TTL_SECONDS = 120;
app.get('/api/camera-ticket', requireTeacher, (req, res) => {
  // Measurement round W25 (2026-12-21): the ticket request is the page's
  // first step after the running+streamReady answer, so its time closes the
  // answer-to-mount gap in the log.
  console.log(`${aiStamp()} [AI] GET /api/camera-ticket received`);
  const secret = process.env.STREAM_TICKET_SECRET || '';
  if (!secret) {
    return res.status(503).json({ error: 'Stream pass-keys are not configured (STREAM_TICKET_SECRET is unset)' });
  }
  const exp = Math.floor(Date.now() / 1000) + STREAM_TICKET_TTL_SECONDS;
  const sig = crypto.createHmac('sha256', secret).update(`exp=${exp}`).digest('hex');
  res.json({ exp, sig, path: `/stream?exp=${exp}&sig=${sig}`, ttlSeconds: STREAM_TICKET_TTL_SECONDS });
});

app.get('/api/ai/enrolled', requireStaff, (req, res) => {
  try {
    const dbPath = enrolledDbPath();
    if (!fs.existsSync(dbPath)) {
      return res.json({ enrolled: [] });
    }
    const raw = fs.readFileSync(dbPath, 'utf-8');
    const json = JSON.parse(raw);
    const enrolled = (json.students || []).map(s => ({
      name: s.name,
      class: s.class,
      enrolled_at: s.enrolled_at,
      student_uuid: s.student_uuid || null,
    }));
    res.json({ enrolled });
  } catch (e) {
    console.error('[ai/enrolled] failed:', e);
    res.status(500).json({ error: 'Failed to read enrolled_students.json' });
  }
});

// DELETE /api/ai/enrolled/:name — remove one student's face embedding.
// Admin-only: this deletes biometric data. Pass ?student_uuid=<id> to target
// one specific student; the name in the path is then only used for legacy
// entries that were enrolled before UUID linking and carry no student_uuid,
// so a namesake's enrollment is never removed by mistake. The
// read-modify-write runs inside withEnrollJsonLock so it cannot interleave
// with a browser enrollment finishing at the same time, and it is refused
// (409) while a CLI enrollment child is running, because that child writes
// the file itself, outside the lock. The aiRunning field keeps its "holds
// stale face prints" meaning: a camera actually running uses the prints
// loaded at its start or last camera open, so a fresh enrolment is not
// recognized until it stops. A standby child waiting with the camera closed
// reloads its face prints at every camera open (contract 2026-12-21), so it
// holds no stale copy and the warning is not due for it.
app.delete('/api/ai/enrolled/:name', requireAdmin, async (req, res) => {
  const target = (req.params.name || '').trim().toLowerCase();
  const uuid = String(req.query.student_uuid || '').trim();
  if (!target && !uuid) return res.status(400).json({ error: 'Student name required' });
  if (cliEnrollBusy()) {
    return res.status(409).json({ error: 'A face enrollment is in progress; try again when it finishes' });
  }
  try {
    const outcome = await withEnrollJsonLock(async () => {
      const dbPath = enrolledDbPath();
      if (!fs.existsSync(dbPath)) return { status: 404, error: 'No faces enrolled yet' };
      const json = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
      const students = Array.isArray(json.students) ? json.students : [];
      let idx = uuid ? students.findIndex((st) => st.student_uuid === uuid) : -1;
      if (idx === -1) {
        // Legacy fallback: only entries with no UUID link may match by name.
        const byName = students
          .map((st, i) => ({ st, i }))
          .filter(({ st }) => !st.student_uuid && (st.name || '').trim().toLowerCase() === target);
        if (byName.length > 1) {
          return { status: 409, error: 'Several legacy enrollments share this name; re-enroll them before removing' };
        }
        if (byName.length === 1) idx = byName[0].i;
      }
      if (idx === -1) return { status: 404, error: 'That student has no enrolled face' };
      const [removed] = students.splice(idx, 1);
      json.students = students;
      writeJsonAtomic(dbPath, json);
      return { removed };
    });
    if (!outcome.removed) return res.status(outcome.status).json({ error: outcome.error });
    const { removed } = outcome;
    logAudit(req.actor.id, 'face.unenroll', removed.student_uuid || null, { name: removed.name });
    // aiRunning means "an AI is running that holds stale face prints": a
    // camera actually running (a standby child with its camera open counts).
    // A standby child waiting with the camera closed reloads its face prints
    // at every camera open, so it holds no stale copy (contract 2026-12-21).
    const aiRunning = aiCameraRunning(aiProcess);
    return res.json({ success: true, name: removed.name, aiRunning });
  } catch (e) {
    console.error('[ai/unenroll] failed:', e);
    return res.status(500).json({ error: 'Failed to update enrolled_students.json' });
  }
});

// The camera value 'browser' means this device's own webcam through the
// teacher's browser (server/deviceStream.js). The recognition child cannot
// open that literal, so it gets the receiver's internal MJPEG address
// instead; the receiver starts lazily, so the address is handed out only
// once the internal server is listening. Every spawn of the recognition
// child resolves its camera argument through this one helper so no path
// passes the raw value through.
async function cameraArgFor(value) {
  if (value !== cameraPick.BROWSER_CAMERA_VALUE) return value;
  await deviceStream.ensureListening();
  return deviceStream.streamUrl();
}

// Shared spawn path for the AI child: POST /api/ai/start, POST /api/ai/restart
// and the crash auto-restart all go through this one function, so there is a
// single source of truth for the settings read, the spawn args, the ai.pid
// write, the stdout/stderr GPU scan and the exit handler. `req` is optional:
// HTTP callers pass it (the audit log needs req.actor), the auto-restart
// passes null. Throws an Error tagged with .status (and .pid when already
// running) so HTTP callers can reply with exactly the response shapes
// /api/ai/start has always produced: 409 already running, 500 missing
// venv/script. Resolves { pid, startedAt } on success.
async function startAiProcess(req, opts = {}) {
  const cameraSourceArg = cameraSource();
  // Any start attempt supersedes a pending camera retry or crash
  // auto-restart: this ask is newer than the still-armed timer (a user
  // Start cancels the retry exactly like a user Stop does).
  cancelPendingAutoRestart();
  // Defect D7 (2026-12-22): a retry's own start must not end the retry cycle
  // it serves. The cancel above clears the cycle truth on every start, so the
  // retry timers pass isCameraRetry and the truth is put back here at once
  // (synchronously, before the first await). The cycle still ends only at the
  // camera open, the used-up branches, or an explicit stop/force-kill/shutdown:
  // those clear the flag in their own paths, and a user start, the enrolment
  // come-back, the reload and a crash respawn keep the plain clearing.
  if (opts.isCameraRetry === true) aiCameraRetrying = true;
  // A standby child waiting with the camera closed is not "already
  // running": the start below opens its camera instead of refusing with a
  // 409 (contract 2026-12-21).
  if (aiCameraRunning(aiProcess)) {
    const err = new Error('AI service already running');
    err.status = 409;
    err.pid = aiProcess.pid;
    throw err;
  }
  // A classroom enrolment session owns the camera flow while it is open, even
  // when its capture script has already ended with an error (the page is
  // still finishing that enrolment): a user start now would fight the
  // enrolment, so it is refused with the sentence that names it. Automatic
  // come-backs (req === null: the enrolment's own restart and the crash
  // auto-restart) pass through; the armed release-watch start drops itself
  // below while a session is open. The /api/ai/start and /api/ai/restart
  // routes answer an ACTIVE capture with their own 409 sentence first; this
  // check is the open-session-with-ended-capture case they do not cover.
  if (req && enrollSession && enrollSession.captureChild) {
    const err = new Error('A face enrolment is using the camera. Close it first; the camera program comes back by itself when the enrolment ends.');
    err.status = 409;
    throw err;
  }
  // Windows: a camera program that just ended can linger on the process
  // list for minutes while it still holds the camera. Ask the real list
  // before spawning: while the camera is still releasing, refuse with the
  // true sentence and arm ONE automatic start for when the camera frees.
  // begin() before check(): the promised automatic start can only fire
  // while the watch is actually polling (a non-empty first list result with
  // no watch running schedules no polling and nothing re-checks later).
  // begin() is a no-op while a watch already runs (the stop and classroom
  // paths may have begun it) and shares its first list call with check().
  cameraRelease.begin();
  const cameraFree = await cameraRelease.check();
  if (!cameraFree) {
    if (!pendingCameraStart) {
      // What the list saw at this refusal: the armed start names it when it
      // finally runs, so the log shows who was still holding the camera.
      pendingCameraStart = { at: Date.now(), held: cameraRelease.state().lastSeen.slice() };
      cameraRelease.onFree(() => {
        if (!pendingCameraStart) return; // exactly one armed start, never two
        const heldEarlier = Array.isArray(pendingCameraStart.held) ? pendingCameraStart.held : [];
        pendingCameraStart = null;
        // A classroom enrolment that opened after the ask now owns the
        // camera flow: a user's late ask is dropped (Start AI again once the
        // enrolment ends). An automatic come-back (req null) still runs:
        // that is the enrolment's own "camera program comes back by itself".
        if (req && enrollSession && enrollSession.captureChild) {
          console.log('[AI] camera free, but a face enrolment is still open: the automatic start is dropped');
          return;
        }
        const heldText = heldEarlier.length > 0
          ? ` (held a moment earlier by: ${heldEarlier.map((p) => `${p.pid} ${p.name}`).join(', ')})`
          : '';
        console.log(`[AI] camera free: starting the camera program that was asked for${heldText}`);
        startAiProcess(req).catch((e) => {
          console.warn('[AI] late camera start failed:', e && e.message ? e.message : e);
        });
      });
    }
    const err = new Error(cameraRelease.message());
    err.status = 409;
    err.waiting = true;
    throw err;
  }
  // A start is happening now: an earlier armed ask is fulfilled, so a stale
  // armed action can never start a second camera program later.
  pendingCameraStart = null;
  const { aiDir, script } = aiPaths();
  const py = pythonCommand();
  if (!fs.existsSync(py.cmd)) {
    const err = new Error(`Python venv not found at ${py.cmd}. Run "python -m venv venv" + "pip install -r requirements.txt" inside ai-service/edge first.`);
    err.status = 500;
    throw err;
  }
  if (!fs.existsSync(script)) {
    const err = new Error(`Script not found at ${script}`);
    err.status = 500;
    throw err;
  }

  // Detection size + match threshold come from the Admin Panel's settings
  // row (cached, fail-safe defaults), so the admin tunes them without code.
  const settings = await getAppSettings();
  console.log(`[AI] start: camera=${maskCameraSource(cameraSourceArg)} det_size=${settings.det_size} threshold=${settings.match_threshold} (one process: ${path.basename(py.cmd)})`);

  // Second already-running guard, immediately before the spawn: the first
  // guard ran BEFORE the awaits above (the camera release check and the
  // settings read), and a camera retry timer, an armed release-watch start
  // or a second Start click can pass it during that window. Without this
  // re-check two spawns would happen from one ask and the first child would
  // keep running unreferenced, holding the camera. Same 409 as the first
  // guard, so every caller's error shape stays unchanged. A standby child
  // waiting with the camera closed is not "already running": the standby
  // branch below opens its camera instead (contract 2026-12-21).
  if (aiCameraRunning(aiProcess)) {
    const err = new Error('AI service already running');
    err.status = 409;
    err.pid = aiProcess.pid;
    throw err;
  }

  // Standby start (contract 2026-12-21): the child is alive as a standby
  // program (models already loaded, camera closed). Starting AI asks the
  // program to open its camera instead of spawning a new process, so the
  // picture arrives without the model load. The release check above already
  // proved the camera free (our own child answers closed), and the readiness
  // shows exactly as after a fresh spawn: through the stream becoming ready
  // and the lines the program prints.
  if (aiProcess && aiProcess.exitCode === null && standbyState.standby) {
    const child = aiProcess;
    // Today's camera argument for the waiting child: the same resolution a
    // fresh spawn builds through cameraArgFor, with cameraSource() read once
    // and reused. The receiver hands its address out lazily, so the browser
    // value becomes the receiver's internal MJPEG address here without
    // starting the receiver: the comparison alone needs no listen.
    const cameraSourceNow = cameraSource();
    const wantedArg = cameraSourceNow === cameraPick.BROWSER_CAMERA_VALUE ? deviceStream.streamUrl() : cameraSourceNow;
    if (aiCameraArg !== wantedArg) {
      // The waiting child keeps the --camera argument it was spawned with
      // (aiCameraArg). The chosen camera changed while it waited (the camera
      // change route ends its own waiting child, but the .env line can also
      // be edited by hand): asking it to open would show the OLD camera, so
      // it is ended with a full exit and a fresh child spawns below with
      // today's argument, owing its start exactly as a spawn does.
      console.log('[AI] the waiting program held another camera: a fresh program starts');
      const stopped = await stopAiProcessAndWait({ fullExit: true, keepDeviceSession: true });
      if (!stopped && aiProcess && aiProcess.exitCode === null) {
        const err = new Error('The waiting camera program did not end; use Restart AI to reload the camera program.');
        err.status = 500;
        throw err;
      }
      // The child ended: fall through to the fresh spawn below.
    } else {
      // A user start begins a fresh camera-retry budget, like a spawn does.
      if (req) aiCameraRetries = 0;
      console.log(`[AI] start: the standby camera program (pid ${child.pid}) opens its camera; no new process is spawned`);
      const answer = await startStandbyCamera();
      if (!answer.ok) {
        const why = answer.reason || `HTTP ${answer.status}`;
        const err = new Error(`The standby camera program did not start the camera (${why}). Use Restart AI to reload the camera program.`);
        err.status = 500;
        throw err;
      }
      // The camera ask was accepted: the opening truth holds from here until
      // the cycle really ends (camera open, retries used up, or a stop), the
      // same truth a scheduled retry reports (defect D7). Without it the first
      // answers of a cycle say cameraRetrying=false and the page flips to its
      // idle truth before the first try even fails (T6 2026-12-23, 15 s flip).
      // A refused ask throws above, so a start that failed never sets the truth.
      aiCameraRetrying = true; // the camera is opening: /api/ai/process reports it (defect D7)
      if (req) logAudit(req.actor.id, 'ai.start', null, { pid: child.pid, standby: true });
      return { pid: child.pid, startedAt: aiStartedAt };
    }
  }

  const childCameraArg = await cameraArgFor(cameraSourceArg);
  const child = spawn(py.cmd, [
    ...py.args, script,
    '--camera', childCameraArg,
    '--det-size', String(settings.det_size),
    '--threshold', String(settings.match_threshold),
    '--classroom', String(settings.classroom_label),
    '--stream-port', String(AI_PORT),
  ], {
    cwd: aiDir,
    windowsHide: false, // let the OpenCV window be visible
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // Force UTF-8 stdout so Python doesn't crash trying to print
      // unicode arrows / em-dashes on Windows' default cp1252 codepage.
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      // Post detections back to THIS server's port (3002 on the test branch).
      PRISM_API_URL: `http://localhost:${PORT}/api/attendance`,
      // Enrollment file the recognizer loads (separate file in AI_TEST_MODE).
      PRISM_ENROLLED_DB: enrolledDbPath(),
      // Standby (contract 2026-12-21): the program loads its models once,
      // then waits with the camera closed; Start AI and Stop AI only open
      // and close the camera. Without the flag it behaves exactly as before.
      PRISM_STANDBY: '1',
    },
  });

  aiProcess = child;
  aiCameraArg = childCameraArg; // the camera this child was spawned with (standby comparison)
  aiStartedAt = new Date().toISOString();
  aiLastExitCode = null;
  aiLastExitAt = null;
  aiLastError = null;
  aiCameraError = null;
  aiCameraEndForced = false; // a fresh run never inherits the previous run's forced camera end
  // A fresh run starts with blank AI Status numbers (defect 2027-01-02).
  resetRunHealth();
  // The standby flags belong to the previous child alone: a fresh child
  // starts as a normal child until its own "[STANDBY] " line says otherwise.
  // A spawn that came from a user start or restart (req), the enrolment
  // come-back or a camera retry (opts.oweStart) owes this child its camera
  // start: the standby branch would have asked /camera/start for it, but a
  // fresh spawn cannot ask while the child is still loading its models. The
  // owed start is asked by itself when the "[STANDBY] ready" line arrives
  // (see noteStandbyLine). A crash auto-restart spawn owes nothing.
  standbyState.spawned(req != null || opts.oweStart === true);
  aiStandbyChildPids = [];
  // A user start (the start/restart routes pass req; the armed release-watch
  // start carries the original ask) begins a fresh run with a fresh
  // camera-retry budget; a retry continues the current one (the enrolment
  // come-back resets the budget itself before its null-req start).
  if (req) aiCameraRetries = 0;

  // Persist the child PID so the NEXT server run can recognize (and reap)
  // this Python process if this Express process dies first (the orphan
  // reaper is the startup sweep that pairs this file with the port holder).
  try {
    fs.writeFileSync(aiPaths().pidPath, String(child.pid), 'utf-8');
  } catch (e) {
    console.warn('[AI] Could not write ai.pid:', e.message);
  }

  // The camera program's own reason for ending, from a "[CAMERA_ERROR] " line
  // on either stream: recorded for the exit handler, put on the page at once
  // (the page polls lastError), and a short end timer armed, because the
  // program can linger on the process list for minutes while it dies.
  // In standby the line is NOT an end (contract 2026-12-21): the program
  // prints the sentence and goes back to "[STANDBY] ready", so no end timer
  // is armed and no tree kill happens; the bounded retry asks for the camera
  // again through startAiProcess, same counter, AI_CAMERA_RETRY_MS apart.
  const noteCameraErrorLine = (line) => {
    if (aiIntentionalStop) {
      // A stop is in flight: the operator closed this camera on purpose, so
      // this line is a side effect of the stop, not a camera error. No retry
      // and no sentence on the page.
      console.log(`[AI] camera error line ignored while a stop is in flight: ${line.trim()}`);
      return;
    }
    aiCameraError = line.slice('[CAMERA_ERROR] '.length).trim();
    aiLastError = aiCameraError;
    if (standbyState.standby) {
      console.log(`[AI] camera error received in standby: ${aiCameraError}; the program stays and will be asked again`);
      if (aiCameraRetries < AI_CAMERA_RETRIES) {
        aiCameraRetries += 1;
        aiLastError = `The camera gave no picture. Trying again by itself (try ${aiCameraRetries} of ${AI_CAMERA_RETRIES + 1})...`;
        console.log(`[AI] camera gave no picture (standby): trying again by itself (try ${aiCameraRetries} of ${AI_CAMERA_RETRIES + 1})`);
        aiCameraRetrying = true; // the retry cycle is running: /api/ai/process reports it (defect D7)
        if (aiCameraRetryTimer) clearTimeout(aiCameraRetryTimer);
        aiCameraRetryTimer = setTimeout(() => {
          aiCameraRetryTimer = null; // fired: the handle would otherwise point at a dead timer
          // oweStart: the retry stands for the camera; when the child died
          // meanwhile and this call SPAWNS, the fresh child owes the camera
          // start on its ready line (a live child takes the standby branch,
          // which asks /camera/start directly and ignores the flag).
          // isCameraRetry: this start IS the retry's own, so startAiProcess
          // puts the cycle truth back after its entry cancel clears it.
          startAiProcess(null, { oweStart: true, isCameraRetry: true })
            .then(({ pid }) => {
              console.log(`[AI] camera retry succeeded: standby camera asked again (child pid ${pid})`);
            })
            .catch((e) => {
              // A refused retry (camera still releasing) arms the release
              // watch's own start; other failures are logged here. The
              // trying-again sentence stays until the next start, an online
              // tick or a standby camera-open line replaces it.
              console.error('[AI] camera retry failed:', e && e.message ? e.message : e);
            });
        }, AI_CAMERA_RETRY_MS);
      } else {
        console.log(`[AI] camera error in standby, retries used up: ${aiCameraError}`);
        aiLastError = aiCameraError;
        aiCameraRetrying = false; // the cycle is over: the page may show the idle truth again (defect D7)
      }
      return;
    }
    console.log(`[AI] camera error received: ${aiCameraError}; waiting for the program to end`);
    if (aiCameraEndTimer) clearTimeout(aiCameraEndTimer);
    aiCameraEndTimer = setTimeout(() => {
      aiCameraEndTimer = null; // fired: the handle would otherwise point at a dead timer
      if (!child || child.exitCode !== null) return; // it ended by itself in time
      console.log('[AI] camera program is stuck leaving after its camera error: ending its process tree');
      aiCameraEndForced = true;
      killTree(child); // the program already said it is ending: the only tree-end for a camera error
    }, CAMERA_END_WAIT_MS);
  };
  // The standby lines (contract 2026-12-21): "[STANDBY] ready" (models
  // loaded, camera closed), "[STANDBY] camera open <route> <fps>",
  // "[STANDBY] camera closed", "[STANDBY] camera silent". The first line
  // marks the child as a standby program; the open/close lines track whether
  // the camera is running right now (aiCameraRunning). A camera open proves
  // the last camera error was transient: the page must not keep the sentence.
  const noteStandbyLine = (line) => {
    if (!line.startsWith('[STANDBY] ')) return;
    // The flags and the owed-start consumption live in standbyState.js
    // (node-tested); this handler keeps the side effects.
    const events = standbyState.noteLine(line.slice('[STANDBY] '.length));
    if (events.firstStandby) {
      console.log('[AI] the camera program is a standby program: it waits with the camera closed between starts');
      // The release watch must never count our own standby child: cache the
      // ids of its child processes once, beside the child's own pid. With
      // the one-process start the interpreter has no children, so this list
      // is usually empty; it still covers the pyvenv.cfg fallback, where a
      // launcher spawns the interpreter.
      listChildPids(child.pid).then((pids) => {
        if (aiProcess === child && standbyState.standby) aiStandbyChildPids = pids;
      });
    }
    if (events.open) {
      aiCameraError = null;
      aiLastError = null;
      // A standby camera open is a new run's start: its AI Status numbers
      // start blank instead of showing the earlier run's (defect 2027-01-02).
      resetRunHealth();
      aiCameraRetrying = false; // the camera opened: any retry cycle is over (defect D7)
      // The camera being open IS the AI being up: a session that sees no
      // face never posts a detection, so the status stayed 'offline' while
      // pictures flowed.
      liveData.aiStatus = 'online';
    } else if (events.closed) {
      // The camera closed without a user's stop (a retry cycle, a silent
      // camera): the link is down until it opens again.
      liveData.aiStatus = 'offline';
    } else if (events.ready) {
      // The start owed to this child (a user start or restart, the enrolment
      // come-back or a camera retry): the fresh spawn could not ask for the
      // camera while the models were loading, so the back end asks by itself
      // now, exactly as the standby start branch would have. Consumed exactly
      // once; readiness shows through the process poll, as after a spawn.
      if (aiProcess === child && standbyState.consumeOwedStart()) {
        console.log('[AI] the standby camera program is ready: opening the camera for the start that was already asked for');
        startStandbyCamera().then((answer) => {
          if (answer.ok) {
            console.log('[AI] the owed camera start was accepted; the camera is opening');
            // The first start's camera ask (the fresh spawn could not ask
            // while the models loaded): the same opening truth as the
            // standby start branch above (defect D7, T6's offline flip at 15 s).
            aiCameraRetrying = true; // the camera is opening: /api/ai/process reports it (defect D7)
          } else {
            const why = answer.reason || `HTTP ${answer.status}`;
            console.error(`[AI] the owed camera start failed (${why}); press Start AI to try again`);
            // The page must hear about it (finding 4, review W9b): the owed
            // start is consumed, so nothing retries by itself. The next
            // camera-open line clears the sentence, so nothing sticks.
            aiLastError = 'The camera did not start by itself: press Start AI.';
          }
        });
      }
    }
  };
  // Measurement round W25 (2026-12-21): the receipt time of the child's own
  // start-path lines ([STANDBY], [ROUTE], [TIME]). The gaps between these
  // receipts split the child's open into faces reload, camera reopen and
  // the measuring window. Receipt time only: the line itself follows
  // unchanged in the [AI:stdout] / [AI:stderr] relay. The two bracket lines
  // name what the gap before them contains, so the next round reads the
  // child's internal split straight from the log (supervisor, 2026-12-21):
  // faces reloaded closes the faces reload and opens the camera reopen;
  // a [ROUTE] line closes the reopen's open, first picture and 0.5 s
  // measuring window (measure_route prints it at the window's end).
  const noteChildLineReceipt = (l) => {
    if (l.startsWith('[STANDBY] faces reloaded')) {
      console.log(`${aiStamp()} [AI] child line received: ${l} (the faces reload is done; the camera reopen starts now)`);
      return;
    }
    if (l.startsWith('[ROUTE] ')) {
      console.log(`${aiStamp()} [AI] child line received: ${l} (this route's open, first picture and measuring window are done)`);
      return;
    }
    if (!l.startsWith('[STANDBY] ') && !l.startsWith('[TIME] ')) return;
    console.log(`${aiStamp()} [AI] child line received: ${l}`);
  };
  child.stdout.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/).filter(Boolean);
    lines.forEach((l) => {
      console.log(`[AI:stdout] ${l}`);
      noteChildLineReceipt(l);
      if (l.includes('GPU_REQUIRED')) aiLastError = GPU_REQUIRED_MSG;
      if (l.startsWith('[CAMERA_ERROR] ')) noteCameraErrorLine(l);
      noteStandbyLine(l);
    });
  });
  child.stderr.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/).filter(Boolean);
    lines.forEach((l) => {
      console.warn(`[AI:stderr] ${l}`);
      noteChildLineReceipt(l);
      if (l.includes('GPU_REQUIRED')) aiLastError = GPU_REQUIRED_MSG;
      if (l.startsWith('[CAMERA_ERROR] ')) noteCameraErrorLine(l);
      noteStandbyLine(l);
    });
  });
  child.on('exit', (code, signal) => {
    console.log(`[AI] Python child exited code=${code} signal=${signal}`);
    aiLastExitCode = code;
    aiLastExitAt = new Date().toISOString();
    if (code === AI_EXIT_GPU_REQUIRED && !aiLastError) aiLastError = GPU_REQUIRED_MSG;
    if (aiProcess === child) {
      aiProcess = null;
      aiCameraArg = null; // the camera argument died with the child
      // The standby flags belong to this child alone: a standby child that
      // really exits is handled exactly as today, but its flags must not
      // leak into the next child (contract 2026-12-21). The owed camera
      // start dies with the child too.
      standbyState.exited();
      aiStandbyChildPids = [];
    }
    clearAiPid(); // child is gone: the recorded PID is stale now
    // The AI link is gone until the next child POSTs (the health-pill fix):
    // flip the health pill offline here so crashes, stops and force-kills
    // all stop claiming 'AI Online'. A successful auto-restart flips it back
    // on its first POST.
    liveData.aiStatus = 'offline';
    // The camera can now be releasing: watch the real list so a start asked
    // during the release waits for it and the page tells the truth. ANY exit
    // of a camera program can leave the camera releasing (a camera error, a
    // crash after the camera opened, or a clean end); begin() is a no-op
    // while the stop or classroom path already watches, and the first list
    // call proves a clean end free at once.
    cameraRelease.begin();
    void cameraRelease.check();
    // Crash auto-restart evaluates every exit; operator-driven exits are
    // filtered out inside, with one exception: an exit after a camera error
    // line still enters the camera branch even when a stop was in flight,
    // and there the operator's stop wins (no retry is armed; see
    // scheduleCrashAutoRestart).
    scheduleCrashAutoRestart(code);
  });
  child.on('error', (err) => {
    console.error('[AI] Spawn error:', err);
    if (aiProcess === child) {
      aiProcess = null;
      aiCameraArg = null; // a failed spawn never opened a camera: nothing to remember
    }
  });

  if (req) logAudit(req.actor.id, 'ai.start', null, { pid: child.pid });
  return { pid: child.pid, startedAt: aiStartedAt };
}

// This device's camera (server/deviceStream.js): the Camera page sends its
// own webcam frames here and the receiver re-serves the newest JPEG as an
// internal MJPEG address the recognition child opens as --camera. One live
// session at a time; a refused frame uses the same sentence as a refused
// ticket so the page shows one message either way.
const DEVICE_SESSION_BUSY = "This device's camera is already in use on another tab.";

app.get('/api/ai/device/ticket', requireTeacher, (req, res) => {
  const sessionId = deviceStream.openSession();
  if (sessionId === null) return res.status(409).json({ error: DEVICE_SESSION_BUSY });
  return res.json({ sessionId });
});

app.post('/api/ai/device/frame', requireTeacher, (req, res) => {
  const { sessionId, image } = req.body || {};
  if (typeof sessionId !== 'string' || !sessionId || typeof image !== 'string' || !image) {
    return res.status(400).json({ error: 'sessionId and image are required' });
  }
  // The page sends a data URL; the receiver wants the raw JPEG bytes.
  const commaAt = image.indexOf(',');
  const base64 = image.startsWith('data:') && commaAt !== -1 ? image.slice(commaAt + 1) : image;
  const outcome = deviceStream.acceptFrame(sessionId, Buffer.from(base64, 'base64'));
  if (!outcome.ok) return res.status(409).json({ error: DEVICE_SESSION_BUSY });
  return res.json({ ok: true, frames: outcome.frames });
});

// The page calls this on pagehide; a missed call is harmless because the
// receiver's silence watch ends the session by itself.
app.delete('/api/ai/device/session', requireTeacher, (req, res) => {
  const { sessionId } = req.body || {};
  if (typeof sessionId === 'string' && sessionId) deviceStream.endSession(sessionId);
  return res.json({ ok: true });
});

// POST /api/ai/start — spawn the Python face-recognition service.
// The spawn itself lives in the shared startAiProcess() above, which the
// restart endpoint and the crash auto-restart reuse.
app.post('/api/ai/start', requireTeacher, async (req, res) => {
  // Measurement round W25 (2026-12-21): the receipt time anchors the click side
  // of the click-to-open-line gap (the page's Start click happens just before).
  console.log(`${aiStamp()} [AI] POST /api/ai/start received`);
  // A classroom enrolment has the camera: a second reader now would fight
  // it. The camera program comes back by itself when the enrolment ends.
  if (classroomCaptureActive()) {
    return res.status(409).json({ error: 'The camera is paused for a face enrolment and comes back by itself when it ends' });
  }
  try {
    const { pid, startedAt } = await startAiProcess(req);
    return res.json({ success: true, pid, startedAt });
  } catch (e) {
    // Deliberate failures carry .status: reply with the same shapes as before
    // the shared-function refactor (409 already running, 500 missing files).
    if (e.status) return res.status(e.status).json(e.pid ? { error: e.message, pid: e.pid } : { error: e.message });
    console.error('[AI start] failed:', e);
    return res.status(500).json({ error: e.message || 'Failed to start AI service' });
  }
});

// Free the receiver's live session once the program's camera is closed, so
// the next start can take a fresh ticket. A missed call is harmless: the
// receiver's silence watch ends the session by itself when frames stop.
function endLiveDeviceSession() {
  const sessionId = deviceStream.state().sessionId;
  if (sessionId) deviceStream.endSession(sessionId);
}

// Stop the supervised child and resolve once its exit handler has actually
// run. /api/ai/stop is fire-and-forget, but the restart flow must not spawn
// the replacement while the old child still holds the webcam and the stream
// port, so this waits for the real exit. Latches aiIntentionalStop first so
// the exit is never mistaken for a crash. Resolves false when nothing is
// running or the child ignored the kill for AI_STOP_GRACE_MS.
const AI_STOP_GRACE_MS = 15 * 1000;
// Stop the supervised child. Default: a standby child (contract 2026-12-21)
// is NOT ended: the camera is closed with POST /camera/stop, the child stays
// in standby (that is the point: the next Start skips the model load), and
// the promise resolves true once the "[STANDBY] camera closed" line arrived
// or GET /status answered closed (wait at most AI_STANDBY_STOP_WAIT_MS,
// polling every AI_STANDBY_STATUS_POLL_MS). A stop not answered in time
// falls back to ending the child as today, so the next Start spawns a fresh
// one. With { fullExit: true } (the restart path) the child is ended as
// today even when it is a standby child, so a restart still reloads
// everything. For a child without standby lines nothing changes. Resolves
// false when nothing is running or the child ignored the kill for
// AI_STOP_GRACE_MS.
function stopAiProcessAndWait(options = {}) {
  const fullExit = options.fullExit === true;
  const keepDeviceSession = options.keepDeviceSession === true;
  return new Promise((resolve) => {
    // An armed crash auto-restart must not outlive an operator stop/restart:
    // when no child is running this call is the ONLY thing standing between
    // the still-armed timer and a respawn the operator just tried to prevent.
    cancelPendingAutoRestart();
    if (!aiProcess || aiProcess.exitCode !== null) return resolve(false);
    const child = aiProcess;
    let settled = false;
    let grace = null;
    const finish = (stopped) => {
      if (settled) return;
      settled = true;
      if (grace) clearTimeout(grace);
      resolve(stopped);
    };
    // The shared spawn registered its own exit handler first, so by the time
    // this fires, aiProcess is already cleared and the pid file removed.
    child.once('exit', () => {
      // The child is gone, but on Windows it can linger on the process list
      // for minutes while it still holds the camera: watch the real list so
      // the page tells the truth and the next start waits for free.
      cameraRelease.begin();
      void cameraRelease.check();
      // The process ending releases its camera: the browser-camera session
      // frees with it.
      // The K7 path (a waiting child that held ANOTHER camera) keeps the device session: it belongs to the page that opened it for the fresh child.
      if (!keepDeviceSession) endLiveDeviceSession();
      finish(true);
    });
    const endStandbyByKill = () => {
      // The standby stop was not answered in time (or the stop could not be
      // asked at all): the child is stuck, so it is ended as today (whole
      // tree) and the next Start spawns a fresh one. Same latch and grace
      // as the clean-stop path below.
      aiIntentionalStop = true; // consumed by the exit handler
      grace = setTimeout(() => finish(false), AI_STOP_GRACE_MS);
      try {
        killTree(child);
      } catch (e) {
        // The kill never landed: release the latch so a later crash can
        // still auto-restart, and report failure.
        aiIntentionalStop = false;
        console.error('[AI] standby stop: kill failed:', e.message);
        finish(false);
      }
    };
    if (standbyState.standby && !fullExit) {
      // Standby keep-alive stop: close the camera only, keep the child. The
      // intentional-stop latch is set first so a crash of the child while
      // the stop is in flight is never mistaken for a crash to auto-restart
      // against the operator's stop (the exit handler consumes it); when the
      // child is KEPT (the success case, no exit happened) the latch is
      // cleared again, so a later genuine crash still auto-restarts.
      aiIntentionalStop = true;
      // The newest intent wins (the server twin of standby.py's
      // handle_camera_stop): a stop asked while a start is still pending
      // cancels the owed start. No state reachable today has both set (the
      // ready line consumed the owed start when it set standby), so this
      // pins the invariant instead of changing any behaviour.
      standbyState.stopAsked();
      stopStandbyCamera(child).then((asked) => {
        if (settled) return;
        if (!asked) return endStandbyByKill();
        waitStandbyCameraClosed(child, AI_STANDBY_STOP_WAIT_MS).then((closed) => {
          if (settled) return;
          if (closed) {
            // Resolved true and the child is KEPT (or it ended during the
            // wait, which the exit handler already handled with the latch).
            aiIntentionalStop = false;
            // The camera is closed while the child stays alive: free the
            // browser-camera session too.
            endLiveDeviceSession();
            return finish(true);
          }
          endStandbyByKill();
        });
      });
      return;
    }
    aiIntentionalStop = true; // consumed by the exit handler
    grace = setTimeout(() => finish(false), AI_STOP_GRACE_MS);
    // Clean stop first (askAiToStopByItself below): the program releases the
    // camera and exits. The kill is only the fallback for a program still
    // alive after the wait.
    askAiToStopByItself(child).finally(() => {
      setTimeout(() => {
        if (settled) return;
        try {
          killTree(child);
        } catch (e) {
          // The kill never landed: release the latch so a later crash can
          // still auto-restart, and report failure.
          aiIntentionalStop = false;
          console.error('[AI] restart: stop failed:', e.message);
          finish(false);
        }
      }, AI_CLEAN_STOP_WAIT_MS).unref();
    });
  });
}

// Ask the camera program to end by itself: POST /shutdown on its stream
// server, with the bridge key. A camera program that is KILLED while it
// waits for a frame keeps the camera until the driver lets go (a dead
// process still holding it), and the next reader gets no picture (seen
// 2026-12-21: three enrolment captures in a row without one).
const AI_CLEAN_STOP_WAIT_MS = 8000;
function askAiToStopByItself(child) {
  const key = process.env.AI_BRIDGE_KEY;
  if (!key || !child || child.exitCode !== null) return Promise.resolve(false);
  return fetch(`http://127.0.0.1:${AI_PORT}/shutdown`, {
    method: 'POST',
    headers: { 'X-PRISM-Key': key },
    signal: AbortSignal.timeout(2000),
  }).then((r) => {
    if (r.ok) console.log('[AI] clean stop asked: the camera program is releasing the camera');
    return r.ok;
  }, () => false);
}

// ── Standby camera program (contract 2026-12-21) ──────────────────────────
// A standby child keeps its HTTP server on the stream port while it waits
// with the camera closed. Every call carries the bridge key as X-PRISM-Key
// and is bounded: a child that does not answer is treated as not answering,
// never as an answer.

// GET /status on our own standby child. Resolves the JSON camera field
// ('closed' | 'open' | 'opening' | 'closing') or null when there is nothing
// trustworthy to read (no live standby child, no key, an error, an odd
// body). Callers must treat null as "no answer".
function standbyCameraStatus() {
  const key = process.env.AI_BRIDGE_KEY;
  if (!key) return Promise.resolve(null);
  return fetch(`http://127.0.0.1:${AI_PORT}/status`, {
    headers: { 'X-PRISM-Key': key },
    signal: AbortSignal.timeout(1500),
  }).then((r) => (r.ok ? r.json() : null))
    .then((j) => (j && typeof j.camera === 'string' ? j.camera : null), () => null);
}

// The release watch's standby probe: the answer only counts while OUR own
// supervised child is alive AND is a standby program; anything else is null
// and the watch falls back to the real process list. Of the JSON camera
// values, "closed" frees the watch at once and "open" keeps it not free;
// the two transient values ("opening", "closing") are answered as null so
// the real list decides: during the opening window the server's own
// tracking still says closed, so the list excludes our own child and a
// second Start click runs idempotently into the standby start (its 409
// already-open is accepted) instead of arming a start that would reopen
// the camera after a later Stop.
function askStandbyChildCamera() {
  const child = aiProcess;
  if (!child || child.exitCode !== null || !standbyState.standby) return Promise.resolve(null);
  return standbyCameraStatus().then((camera) => {
    if (camera === 'closed' || camera === 'open') return camera;
    return null;
  });
}

// True when a standby child's camera is open or opening RIGHT NOW, asked
// live on the child's own status endpoint: the "[STANDBY] camera open" line
// can lag the real open by a moment, and the tracked state alone would call
// that window closed. Only reached when the tracked state already says
// closed (aiCameraRunning covers tracked-open); a null answer (no key, no
// answer) keeps the tracked verdict. "closing" is not busy here: the close
// is the tail of a stop, and a save or an enrolment asked during it ends the
// child (or waits for it) through the full-exit stop path anyway.
async function standbyCameraBusyLive() {
  const child = aiProcess;
  if (!child || child.exitCode !== null || !standbyState.standby || standbyState.cameraOpen) return false;
  const status = await standbyCameraStatus();
  return status === 'open' || status === 'opening';
}

// POST /camera/start on the standby child's own port. True for the two
// accepted answers: 202 (the open runs inside the program) and 409 (the
// camera is already open or opening: the asked-for state is reached).
function startStandbyCamera() {
  const key = process.env.AI_BRIDGE_KEY;
  if (!key) return Promise.resolve({ ok: false, status: 0, reason: 'AI_BRIDGE_KEY is not set' });
  // Measurement round W25 (2026-12-21): sent and answer stamps split the ask
  // round trip from the child's own open time (the open runs after the 202).
  console.log(`${aiStamp()} [AI] POST /camera/start sent to the camera program`);
  return fetch(`http://127.0.0.1:${AI_PORT}/camera/start`, {
    method: 'POST',
    headers: { 'X-PRISM-Key': key },
    signal: AbortSignal.timeout(8000),
  }).then(
    (r) => {
      console.log(`${aiStamp()} [AI] POST /camera/start answered HTTP ${r.status}`);
      return { ok: r.status === 202 || r.status === 409, status: r.status, reason: '' };
    },
    () => {
      console.log(`${aiStamp()} [AI] POST /camera/start got no answer`);
      return { ok: false, status: 0, reason: 'the standby camera program did not answer' };
    },
  );
}

// POST /camera/stop on the standby child's own port. True for the two
// closed answers: 200 (released and the stream stopped) and 409 (the camera
// was already closed). The program itself ends when a release hangs (the
// contract keeps that today's behaviour), so a hanging stop becomes a
// child exit, not a stuck request.
function stopStandbyCamera(child) {
  const key = process.env.AI_BRIDGE_KEY;
  if (!key || !child || child.exitCode !== null) return Promise.resolve(false);
  return fetch(`http://127.0.0.1:${AI_PORT}/camera/stop`, {
    method: 'POST',
    headers: { 'X-PRISM-Key': key },
    signal: AbortSignal.timeout(10000),
  }).then((r) => {
    if (r.ok || r.status === 409) {
      console.log('[AI] standby camera stop asked: the camera program closes the camera and the child stays');
      return true;
    }
    console.warn(`[AI] standby camera stop refused with HTTP ${r.status}`);
    return false;
  }, () => false);
}

// How long a standby stop may take to report the camera closed after the
// POST /camera/stop was accepted, and how often GET /status is polled while
// waiting (the "[STANDBY] camera closed" line ends the wait early).
const AI_STANDBY_STOP_WAIT_MS = 10 * 1000;
const AI_STANDBY_STATUS_POLL_MS = 500;

// Wait (bounded) for the standby child to report the camera closed: the
// "[STANDBY] camera closed" line on stdout (it clears standbyState.cameraOpen)
// or GET /status answering closed, polled every 500 ms. Resolves true when
// closed, when the child ended by itself, or false when the wait ran out.
function waitStandbyCameraClosed(child, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = async () => {
      if (child.exitCode !== null) return resolve(true); // ended by itself: nothing left to keep
      if (!standbyState.cameraOpen) return resolve(true); // the closed line arrived
      const closedByStatus = await standbyCameraStatus().then((camera) => camera === 'closed', () => false);
      if (child.exitCode !== null || !standbyState.cameraOpen || closedByStatus) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, AI_STANDBY_STATUS_POLL_MS).unref();
    };
    tick();
  });
}

// The child process ids directly under a pid (Windows only): the release
// watch must exclude the whole standby child from the real list. With the
// one-process start the interpreter has no children, so this resolves []
// there; the pyvenv.cfg fallback (a launcher spawns the interpreter) is the
// case it still covers. Resolves [] on any failure; the watch then excludes
// the caller pid alone and the next status answer heals the state anyway.
// One bounded query, run once per standby child.
function listChildPids(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || os.platform() !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    exec('powershell -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_Process -Filter \'ParentProcessId=' + pid + '\').ProcessId"', { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err && !stdout) { resolve([]); return; }
      const pids = String(stdout).split(/\r?\n/)
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0);
      resolve(pids);
    });
  });
}

// POST /api/ai/restart — stop the running child (waiting for a real exit),
// then start a fresh one through the shared spawn path. With no child
// running it simply starts one: restart is an idempotent convenience.
// Admin/teacher, like start/stop.
app.post('/api/ai/restart', requireAdminOrTeacher, async (req, res) => {
  if (aiRestartInProgress) {
    return res.status(409).json({ error: 'A restart is already in progress' });
  }
  if (classroomCaptureActive()) {
    return res.status(409).json({ error: 'The camera is paused for a face enrolment and comes back by itself when it ends' });
  }
  aiRestartInProgress = true;
  try {
    if (aiProcess && aiProcess.exitCode === null) {
      // fullExit: a standby child must be FULLY ended here (contract
      // 2026-12-21): restart still reloads everything, so /shutdown is
      // asked, the real exit is awaited and a fresh child spawns below.
      const stopped = await stopAiProcessAndWait({ fullExit: true });
      if (!stopped) {
        return res.status(500).json({ error: 'Existing AI process did not exit; try POST /api/ai/stop or DELETE /api/ai/process' });
      }
    }
    const { pid } = await startAiProcess(req);
    logAudit(req.actor.id, 'ai.restart', null, { pid });
    return res.json({ restarted: true, pid });
  } catch (e) {
    // startAiProcess tags its deliberate failures (.status), so restart
    // answers with the same shapes start would (409 running, 500 venv).
    if (e.status) return res.status(e.status).json(e.pid ? { error: e.message, pid: e.pid } : { error: e.message });
    console.error('[AI restart] failed:', e);
    return res.status(500).json({ error: e.message || 'Failed to restart AI service' });
  } finally {
    aiRestartInProgress = false;
  }
});

// End a program we started WITH everything it started. A Python program of
// this project is one process since the one-process start; only the
// pyvenv.cfg fallback still runs two (the small launcher of the virtual
// environment and the interpreter behind it), and ending the launcher alone
// leaves the interpreter running (2026-12-21: a camera program and an
// enrolment helper stayed alive as orphans after a kill). taskkill /T ends
// the whole tree, which also covers pre-round orphans. None of these throws.
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  killPidTree(child.pid);
}

// Same for a bare process id (an orphan found by its port).
function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (os.platform() === 'win32') {
    exec(`taskkill /PID ${pid} /T /F`, { windowsHide: true }, () => {});
    return;
  }
  try { process.kill(pid, 'SIGKILL'); } catch (_) { /* already gone */ }
}

// The synchronous form, for the exit hook of the back end (nothing async
// runs there).
function killTreeSync(child) {
  if (!child || child.exitCode !== null) return;
  if (os.platform() === 'win32' && Number.isInteger(child.pid)) {
    try { execSync(`taskkill /PID ${child.pid} /T /F`, { windowsHide: true, timeout: 3000 }); } catch (_) { /* already gone */ }
    return;
  }
  try { child.kill(); } catch (_) { /* already gone */ }
}

// Stop the enrolment helper cleanly: it answers POST /shutdown by exiting
// (the complete and cancel routes already do this). A helper whose launcher
// is merely ended keeps answering the capture script, which then never sees
// a refused post and never ends by itself. The fallback after the wait ends
// the helper's whole tree.
const HELPER_EXIT_WAIT_MS = 2000;
function stopHelperByItself(session) {
  const child = session && session.child;
  if (!child || child.exitCode !== null) return;
  if (!session.port) { killTree(child); return; }
  fetch(`http://127.0.0.1:${session.port}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(2000) })
    .catch(() => {})
    .finally(() => setTimeout(() => killTree(child), HELPER_EXIT_WAIT_MS).unref());
}

// POST /api/ai/stop — terminate the running Python child.
app.post('/api/ai/stop', requireTeacher, async (req, res) => {
  // Explicit operator intent: cancel any pending crash auto-restart first.
  // Done before the not-running check on purpose: that branch is exactly the
  // stop-vs-auto-restart race window (#2): child already dead, timer still
  // armed, an operator's Stop must not be answered with a respawn.
  cancelPendingAutoRestart();
  if (!aiProcess || aiProcess.exitCode !== null) {
    return res.status(404).json({ error: 'AI service is not running' });
  }
  const pid = aiProcess.pid;
  // The clean stop, the same one the restart and the enrolment pause use:
  // the program releases the camera and exits; ending its whole tree is only
  // the fallback. stopAiProcessAndWait sets the intentional-stop latch.
  const stopped = await stopAiProcessAndWait();
  if (!stopped) {
    return res.status(500).json({ error: 'The camera program did not stop; try again' });
  }
  // A standby stop KEEPS the child alive on purpose (contract 2026-12-21):
  // its pid file stays with the live child; a real exit removes it (the
  // exit handler and this belt-and-braces line for the ended child).
  if (!(aiProcess && aiProcess.exitCode === null)) clearAiPid();
  liveData.aiStatus = 'offline'; // the exit handler also flips it (#4); a standby child shows Offline
  logAudit(req.actor.id, 'ai.stop', null, { pid });
  return res.json({ success: true, pid });
});

// DELETE /api/ai/process — force-kill whatever holds the AI stream port (#15).
// Admin-only. This is the zombie sweeper: after a server restart the orphaned
// Python child (from the dead server run) is not our aiProcess anymore, so
// /api/ai/stop can't reach it. We find its PID via netstat on the stream port
// and SIGTERM it directly. Our own child's exit handler cleans up its state
// when it is the one being killed.
app.delete('/api/ai/process', requireAdmin, (req, res) => {
  findPortPid(AI_PORT, (portPid) => {
    // Operator force-kill: a pending crash auto-restart must not resurrect
    // whatever we are about to kill (or re-arm after the 404 below) (#2).
    cancelPendingAutoRestart();
    if (!portPid) {
      return res.status(404).json({ error: `No process found listening on port ${AI_PORT}` });
    }
    try {
      // When the target is our own supervised child, latch the intentional
      // stop first so its exit handler does not mistake this operator-driven
      // kill for a crash and respawn the process the admin just killed.
      // Orphans keep the flag untouched (no exit handler will fire for them).
      if (aiProcess && aiProcess.exitCode === null && aiProcess.pid === portPid) {
        aiIntentionalStop = true;
      }
      killPidTree(portPid);
      console.log(`[AI] Force-killed PID ${portPid} holding port ${AI_PORT} (by admin ${req.actor.id})`);
      liveData.aiStatus = 'offline'; // whatever POSTed is now dead (#4)
      logAudit(req.actor.id, 'ai.force_kill', null, { pid: portPid, port: AI_PORT });
      return res.json({ success: true, killed: portPid });
    } catch (e) {
      console.error(`[AI force-kill] failed for PID ${portPid}:`, e);
      return res.status(500).json({ error: e.message || `Failed to kill PID ${portPid}` });
    }
  });
});

// POST /api/ai/enroll — spawn the Python enrollment script for a specific student.
// Blocks for ~5–10s until the Python child exits; the response carries the result.
// Admin-only — we do NOT allow teachers here because enrollment writes face
// embeddings to enrolled_students.json, which is a sensitive operation.
// The Python child writes that file itself, outside withEnrollJsonLock, so
// it must never overlap another writer: it is refused (409) while another
// CLI enrollment or a browser enrollment session is active, and while it
// runs the browser session start and DELETE /api/ai/enrolled/:name refuse.
app.post('/api/ai/enroll', requireAdmin, async (req, res) => {
  const cameraSourceArg = cameraSource();
  const { student_id } = req.body || {};
  if (!student_id) return res.status(400).json({ error: 'student_id required' });
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });
  if (cliEnrollBusy()) {
    return res.status(409).json({ error: 'Another face enrollment is already running' });
  }
  if (browserEnrollActive()) {
    return res.status(409).json({ error: 'A browser enrollment session is active; finish or cancel it first' });
  }
  // Claimed synchronously (before the Supabase awaits below) so two clicks
  // cannot both pass the check. Released on every early return and when the
  // child exits or fails to spawn.
  cliEnrollStarting = true;
  try {
    await spawnCliEnroll(req, res, student_id);
  } finally {
    cliEnrollStarting = false;
  }
});

// Lookup, consent gate and spawn for POST /api/ai/enroll. Either replies with
// an error, or spawns the child and records it in cliEnrollChild (its exit
// handler sends the response).
async function spawnCliEnroll(req, res, student_id) {

  // Look up the student's name + class section name from Supabase
  const { data: student, error } = await supabase
    .from('students')
    .select('full_name, class_section:class_sections(name)')
    .eq('id', student_id)
    .maybeSingle();
  if (error || !student) { res.status(404).json({ error: 'Student not found' }); return; }

  // Server-side PDPA consent gate (defect L2: this legacy endpoint used to
  // trust the client for this). Mirrors /api/ai/enroll/session exactly: the
  // LATEST non-revoked biometric_consents row decides; a missing row counts
  // as pending and is refused too.
  const { data: consentRows, error: consentErr } = await supabase
    .from('biometric_consents')
    .select('granted')
    .eq('student_id', student_id)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1);
  if (consentErr) {
    console.error('[ai/enroll] consent lookup failed:', consentErr.message);
    res.status(500).json({ error: 'Failed to check biometric consent' });
    return;
  }
  const consented = Array.isArray(consentRows) && consentRows.length > 0 && consentRows[0].granted === true;
  if (!consented) {
    res.status(403).json({ error: 'Parent biometric consent not granted' });
    return;
  }

  // One reader of the camera at a time: a recognition camera actually
  // running blocks the enrolment, and a standby child whose camera is open
  // or opening right now counts too (asked live, since the
  // "[STANDBY] camera open" line can lag the real open). A standby child
  // waiting with the camera closed holds nothing (contract 2026-12-21) and
  // reloads its face prints at every camera open, so the fresh enrolment is
  // recognized when the camera starts again: no refusal for that case.
  if (aiCameraRunning(aiProcess) || (await standbyCameraBusyLive())) {
    res.status(409).json({ error: 'Stop the AI service first before enrolling' });
    return;
  }

  const { aiDir } = aiPaths();
  const py = pythonCommand();
  const script = path.join(aiDir, 'enroll_student.py');
  if (!fs.existsSync(script)) { res.status(500).json({ error: 'Enrollment script missing' }); return; }

  console.log(`[AI] enroll: camera=${maskCameraSource(cameraSourceArg)} (one process: ${path.basename(py.cmd)})`);
  const child = spawn(py.cmd, [
    ...py.args, script,
    '--name', student.full_name,
    '--class', student.class_section?.name || 'Unknown',
    // UUID bridge (#18): enroll_student.py stores this as student_uuid next to
    // the embedding, so detections can resolve students by id — unambiguous
    // even for namesakes — instead of falling back to name matching.
    '--student-id', String(student.id),
    '--camera', cameraSourceArg,
    // The admin picked this student deliberately, so a re-enrollment replaces
    // the stored embedding in place instead of tripping the duplicate guard
    // (the old interactive prompt crashed under stdio:'ignore' — EOFError).
    '--overwrite',
  ], {
    cwd: aiDir,
    windowsHide: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    // PRISM_ENROLLED_DB: write to the same file Express reads (test file in AI_TEST_MODE).
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PRISM_ENROLLED_DB: enrolledDbPath() },
  });
  // Track it synchronously, before any spawn 'error' (emitted on nextTick)
  // can fire, so the busy flag is always released.
  cliEnrollChild = child;
  const release = () => { if (cliEnrollChild === child) cliEnrollChild = null; };
  child.on('exit', release);
  child.on('error', release);
  // When the enrolment program ends, its camera can keep releasing for
  // minutes like any camera program: begin the release watch so a start
  // asked during the release waits with the true sentence and fires by
  // itself when the camera is free (the stop path, the classroom path and
  // the recognition child's exit all do the same).
  child.on('exit', () => {
    cameraRelease.begin();
    void cameraRelease.check();
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    const s = d.toString();
    stdout += s;
    s.split(/\r?\n/).filter(Boolean).forEach(l => console.log(`[AI:enroll:stdout] ${l}`));
  });
  child.stderr.on('data', (d) => {
    const s = d.toString();
    stderr += s;
    s.split(/\r?\n/).filter(Boolean).forEach(l => console.warn(`[AI:enroll:stderr] ${l}`));
  });

  child.on('exit', (code) => {
    if (res.headersSent) return; // 'error' already replied
    if (code === 0) {
      logAudit(req.actor.id, 'face.enroll', student_id, { name: student.full_name });
      res.json({ success: true, message: `Enrolled ${student.full_name}` });
    } else {
      // Surface the GPU gate's refusal verbatim — "Enrollment failed" would
      // hide the real (hardware) reason from the admin.
      const gpuBlocked = code === AI_EXIT_GPU_REQUIRED || stderr.includes('GPU_REQUIRED');
      res.status(500).json({
        error: gpuBlocked ? GPU_REQUIRED_MSG : 'Enrollment failed',
        code,
        stderr: stderr.slice(-500),
      });
    }
  });
  child.on('error', (e) => { if (!res.headersSent) res.status(500).json({ error: e.message }); });
}

// ── Browser enrollment sessions (Phase 1) ────────────────────────────────
// In-browser enrollment: the admin's webcam (in the React page) captures the
// frames, this server relays them to a local headless Python helper
// (enroll_server.py) that holds InsightFace, and on completion this server
// writes enrolled_students.json itself. The classroom webcam (held by the
// face_recognition.py child) is NOT involved, so a session is deliberately
// ALLOWED while the recognition AI is running. The CLI fallback (POST
// /api/ai/enroll above) stays untouched for machines without the helper.

// Module-level single-session state: only one browser enrollment at a time.
let enrollSession = null; // { id, studentId, studentName, studentClass, child, captureChild?, port, startedAt, lastActivityAt }
// True while POST /api/ai/enroll/session is between its "already active"
// check and assigning enrollSession (helper startup takes seconds). Claimed
// synchronously, so a double-click or two admins cannot each spawn a helper.
let enrollSessionStarting = false;

// A session idles from its last frame, complete or classroom-capture call.
// Past ENROLL_SESSION_IDLE_MS (5 minutes, matching the helper's own
// --idle-timeout 300) the session is torn down, so one abandoned session
// can never block every later enrollment with 409 "already active". Checked
// at the top of each session route and every minute on the timer below.
// captureChild (the classroom capture script) is killed too when present.
function dropStaleEnrollSession(now = Date.now()) {
  const session = enrollSession;
  if (!session || !isEnrollSessionStale(session, now, ENROLL_SESSION_IDLE_MS)) return;
  console.log(`[AI:enroll-session] dropped stale session for ${session.studentName} (idle for over ${Math.round(ENROLL_SESSION_IDLE_MS / 1000)}s)`);
  if (session.child && session.child.exitCode === null) {
    stopHelperByItself(session);
  }
  // The shared end-of-enrollment hook removes the classroom preview file
  // and stops the capture script cleanly (the helper is already gone, so the
  // script ends by itself on its refused post) and puts the camera program
  // back once that script has exited. A capture script killed outright keeps
  // the camera until the driver lets go.
  afterEnrollmentEnded(session);
  enrollSession = null;
}

// Refresh the idle clock: called when the session is created and on every
// frame, complete or classroom-capture call for that session.
function touchEnrollSession(sessionId) {
  if (enrollSession && enrollSession.id === sessionId) {
    enrollSession.lastActivityAt = new Date().toISOString();
  }
}

setInterval(() => {
  dropStaleEnrollSession();
  checkClassroomCaptureHealth();
}, 60 * 1000).unref();

// One place for every end-of-enrollment path (cancel, successful complete,
// stale drop): stop the classroom capture child and start the camera
// program again when the enrolment paused it. The browser-enrolment
// session's lifecycle and the classroom-capture flow share this exact hook
// name.
function afterEnrollmentEnded(session) {
  if (!session) return;
  if (session.wasRunning) {
    // The camera program was running before the enrolment paused it: bring
    // it back (once: the flag is cleared here), and only after the capture
    // script has released the camera.
    session.wasRunning = false;
    restartPausedCamera(session.actorId, 'enrolment ended', session.captureChild);
  } else {
    stopClassroomCapture(session);
  }
}

// True while a classroom enrolment's capture script is running: the camera
// is theirs and the recognition program must stay off it.
function classroomCaptureActive() {
  return !!(enrollSession && enrollSession.captureChild && enrollSession.captureChild.exitCode === null);
}

// Bring the camera program back after a classroom enrolment paused it.
// Fire and forget: the answer that triggered it never waits or fails on
// this. Guarded like an operator restart so the two can never overlap.
function restartPausedCamera(actorId, reason, captureChild) {
  const start = () => {
    // A standby child waiting with the camera closed is not "already back":
    // its camera must be asked open again (contract 2026-12-21).
    if (aiCameraRunning(aiProcess)) return; // already back
    if (aiRestartInProgress) {
      console.log('[AI:enroll-camera] not started again: a restart is already in progress');
      return;
    }
    aiRestartInProgress = true;
    // The come-back begins a fresh run of the camera program: fresh
    // camera-retry budget, like a user start.
    aiCameraRetries = 0;
    (async () => {
      try {
        const { pid } = await startAiProcess(null, { oweStart: true }); // the come-back owes the camera start
        logAudit(actorId || null, 'ai.start', null, { pid, reason });
        console.log(`[AI:enroll-camera] camera program started again (${reason}), pid ${pid}`);
      } catch (e) {
        console.error('[AI:enroll-camera] camera program could not be started again:', e.message);
      } finally {
        aiRestartInProgress = false;
      }
    })();
  };
  // The camera program starts only once the capture script has really
  // exited: two readers of one camera give a picture to neither.
  if (captureChild && captureChild.exitCode === null) {
    stopClassroomCapture({ child: null, captureChild });
  }
  waitForExitThen(captureChild || null, ENROLL_CAPTURE_EXIT_WAIT_MS + 2000, start);
}

// Wait (bounded) for a child that is exiting by itself, then continue.
function waitForExitThen(child, ms, next) {
  if (!child || child.exitCode !== null) { next(); return; }
  let done = false;
  const go = () => { if (!done) { done = true; next(); } };
  child.once('exit', go);
  setTimeout(go, ms).unref();
}

// The capture side of a classroom session is over before the page is done
// with it (a capture error, a silent camera, a crashed script): the error
// text stays on the session for GET /api/ai/enroll/progress, the helper and
// the capture script are stopped, and the camera program comes back at
// once, whatever the page does next.
function endClassroomCapture(session, text) {
  if (!session) return;
  if (text && !session.captureError) session.captureError = text;
  const capture = stopClassroomCapture(session);
  if (session.wasRunning) {
    session.wasRunning = false;
    restartPausedCamera(session.actorId, 'classroom capture ended early', capture);
  }
}

// Stop the classroom capture side cleanly. The helper goes first: with
// nobody to answer, the capture script ends by itself on its next frame (its
// post is refused) and releases the camera through its own exit path. A
// script still alive after ENROLL_CAPTURE_EXIT_WAIT_MS is killed (it is
// stuck, not reading). Returns the capture child while it is still
// exiting, else null.
const ENROLL_CAPTURE_EXIT_WAIT_MS = 8000;
function stopClassroomCapture(session) {
  if (!session) return null;
  if (session.child && session.child.exitCode === null) {
    stopHelperByItself(session);
  }
  const capture = session.captureChild;
  if (!capture || capture.exitCode !== null) return null;
  // When the capture script has really ended, its camera may still be
  // releasing (a lingering process can hold it for minutes on Windows):
  // start the release watch so a paused camera program starts by itself
  // when the camera is free.
  capture.once('exit', () => {
    cameraRelease.begin();
    void cameraRelease.check();
  });
  // The stop signal: closing the script's stdin ends it at its next step,
  // whatever its helper is still doing. A script still alive after
  // ENROLL_CAPTURE_EXIT_WAIT_MS is ended with its whole tree (it is stuck,
  // not reading).
  session.captureStopAsked = true;
  if (capture.stdin && !capture.stdin.writableEnded) {
    try { capture.stdin.end(); } catch (_) { /* already closed */ }
  }
  setTimeout(() => {
    if (capture.exitCode === null) {
      console.warn('[AI:enroll-capture] the capture script did not end by itself: stopping it');
      killTree(capture);
    }
  }, ENROLL_CAPTURE_EXIT_WAIT_MS).unref();
  return capture;
}

// A classroom capture that goes silent is a stuck camera read. Checked on
// every progress read and every minute on the timer, so a dead camera never
// leaves the enrolment hanging until the 5 minute rule.
function checkClassroomCaptureHealth(now = Date.now()) {
  const session = enrollSession;
  if (!session) return;
  const text = captureSilenceError(session, now);
  if (!text) return;
  console.warn(`[AI:enroll-capture] ${text}: ending the capture side by itself`);
  endClassroomCapture(session, text);
}

// Matches enroll_student.py's default --captures (5). The helper announces
// the authoritative per-frame count; this is only what /api/ai/enroll/session
// returns so the UI can show a target before the first frame arrives.
const ENROLL_REQUIRED_CAPTURES = 5;

// Guided-enrollment poses, one banked capture per pose in this order (same
// list as ai-service/edge/enroll_pose.py's POSE_ORDER). /api/ai/enroll/complete
// writes the helper's per-pose prints under these names into
// enrolled_students.json as pose_embeddings.
const ENROLL_POSE_ORDER = ['front', 'left', 'right', 'up', 'down'];

// enroll_server.py prints "ENROLL_READY port=<P>" on stdout once its HTTP
// server is listening, and refuses without CUDA/DirectML by printing
// GPU_REQUIRED and exiting with code 3 (same contract as the other AI
// children, mapped to the same user-facing message below).
const ENROLL_HELPER_START_TIMEOUT_MS = 45 * 1000;

// Serialize Express's own writes to enrolled_students.json (browser
// enrollment completion and DELETE /api/ai/enrolled/:name) through a promise
// chain. The CLI fallback (POST /api/ai/enroll) spawns enroll_student.py,
// which writes the file itself OUTSIDE this lock, so it is kept apart by
// mutual exclusion instead: the CLI route refuses while a browser session
// (or another CLI enrollment) is active, and the session start and the
// delete route refuse while a CLI child runs. enroll_student.py also
// re-reads the file right before saving rather than writing a stale copy.
let enrollJsonWriteChain = Promise.resolve();
function withEnrollJsonLock(fn) {
  const run = enrollJsonWriteChain.then(fn, fn);
  enrollJsonWriteChain = run.then(() => {}, () => {});
  return run;
}

// CLI enrollment (POST /api/ai/enroll) state. cliEnrollStarting covers the
// Supabase lookups before the spawn; cliEnrollChild is the running child.
let cliEnrollChild = null;
let cliEnrollStarting = false;
function cliEnrollBusy() {
  return cliEnrollStarting || !!(cliEnrollChild && cliEnrollChild.exitCode === null);
}
function browserEnrollActive() {
  return enrollSessionStarting || !!(enrollSession && enrollSession.child.exitCode === null);
}

// Write JSON so a crash can never leave a truncated file: write a uniquely
// named temp file in the same directory, fsync it, then rename it over the
// original (rename within one volume is atomic, and fs.renameSync replaces
// an existing file on NTFS too). On Windows the rename can fail briefly with
// EPERM/EBUSY/EACCES while another process has the target open, so it is
// retried a few times before giving up. Same format as before: indent 2,
// raw UTF-8 (matches enroll_student.save_database, ensure_ascii=False).
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx');
  try {
    try {
      fs.writeSync(fd, JSON.stringify(data, null, 2), null, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const retryable = new Set(['EPERM', 'EBUSY', 'EACCES']);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (e) {
        if (!retryable.has(e.code) || attempt >= 4) throw e;
        // Brief synchronous back-off (50, 100, 150, 200 ms).
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
      }
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* already gone */ }
    throw e;
  }
}

// time.strftime("%Y-%m-%dT%H:%M:%S") equivalent in LOCAL time, the exact
// enrolled_at format enroll_student.py writes (toISOString would be UTC).
function localEnrollTimestamp(d) {
  const t = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  return `${localDateStr(d)}T${t}`;
}

// If Express exits while a helper is up, take the helper down with it so no
// headless Python process outlives the server (the helper also idle-exits
// after 5 minutes on its own via --idle-timeout 300).
process.on('exit', () => {
  // The back end is going down: no armed timer may outlive it (the timers
  // would die with the process anyway; this keeps the hook explicit about
  // the crash auto-restart and camera retry).
  cancelPendingAutoRestart();
  if (enrollSession && enrollSession.child.exitCode === null) {
    killTreeSync(enrollSession.child);
  }
  if (enrollSession && enrollSession.captureChild && enrollSession.captureChild.exitCode === null) {
    killTreeSync(enrollSession.captureChild);
  }
  // The recognition child too (finding 5, review W9b): the signal handlers
  // below ask it to stop by itself first; this bounded tree kill is the
  // fallback for a child that ignored the ask, and the only end for a hard
  // crash that never ran a signal handler. No-op when nothing is running.
  killTreeSync(aiProcess);
});

// Signals (Ctrl+C in the console, a service stop): the back end's own end
// ends the recognition child too (finding 5, review W9b; the contract says
// /shutdown is used when the back end itself ends). The child is asked to
// stop by itself so it releases the camera (fire-and-forget), the enrolment
// helper the same way, and no armed respawn timer may outlive the process.
// The exit hook above is the bounded fallback for whatever is left. The wait
// is bounded at AI_SIGNAL_EXIT_WAIT_MS (at most 3 s) and ends early the
// moment the recognition child (the camera holder) is gone; a second signal
// ends the process at once.
const AI_SIGNAL_EXIT_WAIT_MS = 3000;
let signalExitStarted = false;
function endBySignal(signal) {
  // What the signal demands: the POSIX convention (128 + signal number),
  // so a wrapper can tell a Ctrl+C end from a service stop.
  const exitCode = signal === 'SIGINT' ? 128 + 2 : 128 + 15;
  if (signalExitStarted) {
    process.exit(exitCode);
    return;
  }
  signalExitStarted = true;
  cancelPendingAutoRestart();
  aiIntentionalStop = true; // the child's exit while we die is never a crash: nobody respawns
  const child = aiProcess;
  if (child && child.exitCode === null) {
    askAiToStopByItself(child); // fire-and-forget: the program releases the camera and exits
  }
  if (enrollSession && enrollSession.child && enrollSession.child.exitCode === null) {
    stopHelperByItself(enrollSession); // fire-and-forget shutdown, the helper's own fallback inside
  }
  const tick = () => {
    const recognitionAlive = !!(aiProcess && aiProcess.exitCode === null);
    if (recognitionAlive && Date.now() < signalExitDeadline) {
      setTimeout(tick, 200);
      return;
    }
    process.exit(exitCode);
  };
  const signalExitDeadline = Date.now() + AI_SIGNAL_EXIT_WAIT_MS;
  tick();
}
process.on('SIGINT', () => endBySignal('SIGINT'));
process.on('SIGTERM', () => endBySignal('SIGTERM'));

// POST /api/ai/enroll/session - start a browser-enrollment session for one
// student. Admin-only, same reasoning as POST /api/ai/enroll: this path ends
// in face embeddings being written, which is a sensitive operation.
app.post('/api/ai/enroll/session', requireAdmin, async (req, res) => {
  const { student_id } = req.body || {};
  if (!student_id) return res.status(400).json({ error: 'student_id required' });
  if (!supabase) return res.status(503).json({ error: 'Supabase not configured' });

  // Look up the student's id, name + class section name from Supabase.
  const { data: student, error } = await supabase
    .from('students')
    .select('id, full_name, class_section:class_sections(name)')
    .eq('id', student_id)
    .maybeSingle();
  if (error || !student) return res.status(404).json({ error: 'Student not found' });

  // Server-side PDPA consent gate (the legacy CLI endpoint /api/ai/enroll
  // now enforces this identical gate). Mirrors the client rule in AdminPanel.jsx
  // (consentStatusFor(studentId) === 'granted'): the LATEST non-revoked
  // biometric_consents row decides; a missing row counts as pending and is
  // refused too.
  const { data: consentRows, error: consentErr } = await supabase
    .from('biometric_consents')
    .select('granted')
    .eq('student_id', student_id)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1);
  if (consentErr) {
    console.error('[ai/enroll-session] consent lookup failed:', consentErr.message);
    return res.status(500).json({ error: 'Failed to check biometric consent' });
  }
  const consented = Array.isArray(consentRows) && consentRows.length > 0 && consentRows[0].granted === true;
  if (!consented) {
    return res.status(403).json({ error: 'Parent biometric consent not granted' });
  }

  // One helper at a time. A session whose helper already died does not block
  // a new one; the frame endpoint clears the stale state on its next call.
  // A session idle past 5 minutes is dropped right here instead of blocking.
  dropStaleEnrollSession();
  if (enrollSessionStarting || (enrollSession && enrollSession.child.exitCode === null)) {
    return res.status(409).json({ error: 'An enrollment session is already active' });
  }
  // The CLI enrollment child writes enrolled_students.json outside
  // withEnrollJsonLock, so a browser session must not start alongside it.
  if (cliEnrollBusy()) {
    return res.status(409).json({ error: 'A CLI face enrollment is running; try again when it finishes' });
  }
  enrollSessionStarting = true;
  try {
    return await startEnrollSession(req, res, student);
  } finally {
    enrollSessionStarting = false;
  }
});

// Spawn the helper and wait for it to come up. Only called with
// enrollSessionStarting held by the route above.
async function startEnrollSession(req, res, student) {
  // source: 'browser' (default) captures from the admin's own browser
  // camera; 'classroom' captures from the recognition camera (CAMERA_INDEX).
  // A classroom session pauses the camera program first and waits for its
  // real exit: one reader of the camera at a time. Browser sessions stay
  // deliberately allowed while the recognition AI runs (the admin's browser
  // camera is a different device).
  const source = req.body && req.body.source === 'classroom' ? 'classroom' : 'browser';
  const cameraSourceArg = cameraSource();

  // Every file check comes BEFORE the camera program is paused, so a
  // refused start never leaves it stopped.
  const settings = await getAppSettings(); // det_size from Admin settings (cached, fail-safe default 320)
  const { aiDir } = aiPaths();
  const py = pythonCommand();
  const script = path.join(aiDir, 'enroll_server.py');
  if (!fs.existsSync(py.cmd)) {
    return res.status(500).json({
      error: `Python venv not found at ${py.cmd}. Run "python -m venv venv" + "pip install -r requirements.txt" inside ai-service/edge first.`,
    });
  }
  if (!fs.existsSync(script)) {
    return res.status(500).json({ error: 'Enrollment helper missing (ai-service/edge/enroll_server.py)' });
  }
  // The capture script must exist before the helper starts: a classroom
  // session without it is refused up front.
  const captureScript = path.join(aiDir, 'enroll_capture_classroom.py');
  if (source === 'classroom' && !fs.existsSync(captureScript)) {
    return res.status(500).json({ error: 'Classroom capture script missing (ai-service/edge/enroll_capture_classroom.py)' });
  }

  // An operator restart in flight would start the camera program a moment
  // from now: let it finish first, so the pause below sees the real state.
  if (source === 'classroom') {
    const restartDeadline = Date.now() + 15000;
    while (aiRestartInProgress && Date.now() < restartDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  // One reader of the camera at a time: a classroom session pauses the
  // camera program and waits for its real exit. A standby child waiting
  // with the camera closed holds no camera (contract 2026-12-21): the
  // pause below then only runs when the camera is actually open, and the
  // stop asks the standby child to close it (the child stays).
  const wasRunning = aiCameraRunning(aiProcess);
  if (source === 'classroom' && wasRunning) {
    const pausedPid = aiProcess.pid;
    const stopped = await stopAiProcessAndWait();
    if (!stopped) {
      // The old child is still dying: the camera comes back the moment it
      // is really gone, so a refused enrolment never leaves it stopped.
      const dying = aiProcess;
      if (dying && dying.exitCode === null) {
        dying.once('exit', () => restartPausedCamera(req.actor.id, 'the camera program did not stop for the enrolment'));
      } else {
        restartPausedCamera(req.actor.id, 'the camera program did not stop for the enrolment');
      }
      return res.status(503).json({ error: 'The camera program could not be stopped for the enrolment' });
    }
    logAudit(req.actor.id, 'ai.stop', null, { pid: pausedPid, reason: 'face-enroll-pause' });
  }

  console.log(`[AI] enroll-server start (one process: ${path.basename(py.cmd)})`);
  const child = spawn(py.cmd, [
    ...py.args, script,
    // Port 0 = the helper picks a free ephemeral port and announces it on
    // stdout, so there is no fixed port to collide with.
    '--port', '0',
    // 5 minutes idle = a helper whose server died exits by itself instead of
    // lingering as an orphaned GPU-model process (enroll_server.py's own
    // default is 600; 300 matches ENROLL_SESSION_IDLE_MS).
    '--idle-timeout', '300',
    '--det-size', String(settings.det_size),
  ], {
    cwd: aiDir,
    windowsHide: true, // headless helper, nothing to show on screen
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  });

  // Log everything the helper says for its whole lifetime, watch for the
  // ready line and the GPU refusal, and keep a stderr tail for the
  // startup-failure response below.
  let readyPort = null;
  let gpuSignalled = false;
  let stderrTail = '';
  child.stdout.on('data', (d) => {
    const s = d.toString();
    s.split(/\r?\n/).filter(Boolean).forEach((l) => console.log(`[AI:enroll-server:stdout] ${l}`));
    const m = s.match(/ENROLL_READY\s+port=(\d+)/);
    if (m) readyPort = parseInt(m[1], 10);
    if (s.includes('GPU_REQUIRED')) gpuSignalled = true;
  });
  child.stderr.on('data', (d) => {
    const s = d.toString();
    stderrTail = (stderrTail + s).slice(-2000);
    s.split(/\r?\n/).filter(Boolean).forEach((l) => console.warn(`[AI:enroll-server:stderr] ${l}`));
    if (s.includes('GPU_REQUIRED')) gpuSignalled = true;
  });
  child.on('exit', (code, signal) => {
    // Session state is intentionally left in place so the frame endpoint can
    // return its dedicated "helper stopped" answer; this is just the log line.
    console.log(`[AI:enroll-server] helper exited code=${code} signal=${signal}`);
  });

  // Wait for ENROLL_READY, a GPU refusal (exit 3 / GPU_REQUIRED marker), a
  // spawn error, or the startup deadline, whichever comes first.
  const outcome = await new Promise((resolve) => {
    let settled = false;
    let spawnErr = null;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), ENROLL_HELPER_START_TIMEOUT_MS);
    child.on('error', (e) => { spawnErr = e; });
    const poll = setInterval(() => {
      if (spawnErr) finish({ ok: false, reason: 'error', message: spawnErr.message });
      else if (readyPort !== null) finish({ ok: true, port: readyPort });
      else if (child.exitCode !== null) finish({
        ok: false,
        reason: 'exit',
        code: child.exitCode,
        gpu: gpuSignalled || child.exitCode === AI_EXIT_GPU_REQUIRED,
      });
    }, 100);
  });

  if (!outcome.ok) {
    killTree(child);
    if (outcome.reason === 'exit' && outcome.gpu) {
      // Same hardware refusal as the CLI path: surface the real reason
      // instead of a generic "failed to start".
      if (source === 'classroom' && wasRunning) restartPausedCamera(req.actor.id, 'enrolment could not start');
      return res.status(503).json({ error: GPU_REQUIRED_MSG });
    }
    if (source === 'classroom' && wasRunning) restartPausedCamera(req.actor.id, 'enrolment could not start');
    return res.status(500).json({
      error: 'Enrollment helper failed to start',
      stderr: outcome.reason === 'error' ? String(outcome.message || '') : stderrTail.slice(-500),
    });
  }

  const sessionId = `es_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  enrollSession = {
    id: sessionId,
    studentId: student.id,
    studentName: student.full_name,
    studentClass: student.class_section?.name || 'Unknown',
    child,
    port: outcome.port,
    startedAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
    actorId: req.actor.id,
  };

  if (source === 'classroom') {
    // Classroom capture: the helper banks a capture whenever the head
    // is in the pose it asks for; this script keeps feeding frames until
    // done. The card watches the helper's live /stream route through
    // GET /api/ai/enroll/stream; nothing is ever written to disk.
    enrollSession.wasRunning = wasRunning;
    enrollSession.progress = null;      // last JSON progress line of the capture script
    enrollSession.captureError = null;  // text after a CAPTURE_ERROR line
    enrollSession.captureDone = false;  // CAPTURE_DONE seen on stdout
    enrollSession.lastProgressAt = null;
    enrollSession.captureStartedAt = Date.now(); // the silence check counts from here

    let captureChild = null;
    try {
      console.log(`[AI] enroll-capture start (one process: ${path.basename(py.cmd)})`);
      captureChild = spawn(py.cmd, [
        ...py.args, captureScript,
        '--helper-port', String(outcome.port),
      ], {
        cwd: aiDir,
        windowsHide: true,
        // stdin is a pipe: closing it is the back end's stop signal (the
        // script ends at its next step, whatever its helper is still doing).
        stdio: ['pipe', 'pipe', 'pipe'],
        // CAMERA_INDEX travels by environment (it may hold credentials),
        // the same value the recognition child gets as --camera.
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', CAMERA_INDEX: cameraSourceArg },
      });
    } catch (e) {
      // Spawn itself refused (bad arguments): take the helper down, end the
      // session cleanly and put the camera back if the enrolment paused it.
      console.error('[AI:enroll-capture] spawn failed:', e.message);
      killTree(child);
      afterEnrollmentEnded(enrollSession);
      enrollSession = null;
      return res.status(500).json({ error: 'Classroom capture could not be started' });
    }
    enrollSession.captureChild = captureChild;

    // Tail the capture script: JSON lines refresh session.progress (read by
    // GET /api/ai/enroll/progress), CAPTURE_ERROR keeps the session alive so
    // the page can read the error, CAPTURE_DONE flips the done flag.
    let lineBuf = '';
    const handleCaptureLine = (l) => {
      console.log(`[AI:enroll-capture:stdout] ${l}`);
      if (!enrollSession || enrollSession.id !== sessionId) return; // session already ended
      if (l.startsWith('CAPTURE_ERROR')) {
        const text = l.replace(/^CAPTURE_ERROR\s*/, '').trim() || 'Classroom camera capture failed';
        // The session record stays so the page reads the reason through
        // /progress; the capture side ends now and the camera comes back.
        endClassroomCapture(enrollSession, text);
        return;
      }
      if (l.startsWith('CAPTURE_DONE')) {
        enrollSession.captureDone = true;
        return;
      }
      const t = l.trim();
      if (t.startsWith('{')) {
        try {
          enrollSession.progress = JSON.parse(t);
          enrollSession.lastProgressAt = Date.now();
        } catch (_) { /* partial line: the next one wins */ }
      }
    };
    captureChild.stdout.on('data', (d) => {
      lineBuf += d.toString();
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || '';
      lines.filter(Boolean).forEach(handleCaptureLine);
    });
    captureChild.stderr.on('data', (d) => {
      d.toString().split(/\r?\n/).filter(Boolean).forEach((l) => console.warn(`[AI:enroll-capture:stderr] ${l}`));
    });
    captureChild.on('exit', (code, signal) => {
      console.log(`[AI:enroll-capture] capture script exited code=${code} signal=${signal}`);
      // Before CAPTURE_DONE an exit is never wanted (a crash, a dead camera,
      // a CAPTURE_ERROR line already stored): say why, end the capture side
      // and bring the camera back without waiting for the page.
      if (enrollSession && enrollSession.id === sessionId && !enrollSession.captureDone) {
        const ended = () => {
          // A stop the back end asked for (stdin closed) is not a crash: the
          // caller that asked already handles the camera program.
          if (enrollSession && enrollSession.id === sessionId && !enrollSession.captureDone && !enrollSession.captureStopAsked) {
            const text = enrollSession.captureError
              || `The classroom camera capture stopped unexpectedly (exit code ${code})`;
            endClassroomCapture(enrollSession, text);
          }
        };
        // stdout can land a moment after the exit event: give a clean exit
        // a tick to deliver its CAPTURE_DONE line before calling it a crash.
        if (code === 0) setTimeout(ended, 500);
        else ended();
      }
    });
    captureChild.on('error', (e) => {
      console.error('[AI:enroll-capture] spawn error:', e.message);
      if (enrollSession && enrollSession.id === sessionId && !enrollSession.captureError) {
        endClassroomCapture(enrollSession, 'Classroom camera capture could not be started');
      }
    });

    return res.json({
      session_id: sessionId,
      student_name: student.full_name,
      required_captures: ENROLL_REQUIRED_CAPTURES,
      source: 'classroom',
      camera_label: describeCameraSource(cameraSourceArg),
    });
  }

  return res.json({
    session_id: sessionId,
    student_name: student.full_name,
    required_captures: ENROLL_REQUIRED_CAPTURES,
  });
}

// POST /api/ai/enroll/frame - relay one browser-camera frame to the helper.
// Body: { session_id, image, mode? } where image is a data URL or a raw
// base64 JPEG and mode is 'preview' (default) or 'capture'. The helper's
// verdict JSON is relayed to the client unchanged, status code included;
// alongside the verdict fields it now carries the guided-pose answer
// (next_pose, pose_measured, pose_ok, pose_hint, banked, done). Banking is
// decided by the helper (verdict ok AND the asked pose held), so this
// route handles no pose state of its own: it forwards mode and passes the
// pose fields straight through.
app.post('/api/ai/enroll/frame', requireAdmin, async (req, res) => {
  dropStaleEnrollSession(); // an idle session is dropped here, before this frame is relayed
  const { session_id, image, mode } = req.body || {};
  if (!session_id || !image) return res.status(400).json({ error: 'session_id and image required' });
  if (!enrollSession || enrollSession.id !== session_id) {
    return res.status(404).json({ error: 'No active enrollment session' });
  }
  touchEnrollSession(session_id);
  if (enrollSession.child.exitCode !== null) {
    enrollSession = null; // dead helper: drop the stale session
    return res.status(410).json({ error: 'Enrollment helper stopped; start again' });
  }
  // Accept both data URLs ("data:image/jpeg;base64,...") and raw base64.
  const dm = /^data:image\/[a-z0-9.+-]+;base64,/i.exec(image);
  const image_b64 = dm ? image.slice(dm[0].length) : image;
  try {
    const r = await fetch(`http://127.0.0.1:${enrollSession.port}/frame`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_b64, mode: mode === 'capture' ? 'capture' : 'preview' }),
    });
    const data = await r.json().catch(() => ({}));
    return res.status(r.status).json(data);
  } catch (_) {
    // The helper died between the liveness check above and this call.
    enrollSession = null;
    return res.status(410).json({ error: 'Enrollment helper stopped; start again' });
  }
});

// The recognition camera session uses the face prints loaded at its start
// or its last camera open, so after a successful enrollment a child whose
// camera is RUNNING must be restarted to see the new face, with the camera
// coming back (the reload owes the camera start). A standby child waiting
// with the camera closed reloads its face prints at every camera open
// (contract 2026-12-21): nothing to restart for it, and the operator's stop
// keeps the camera closed. Same internal stop and start the /api/ai/restart
// route uses (full exit, then a fresh spawn), but fire and forget: the
// enrollment answer never waits on it and a failure is only logged. The
// aiRestartInProgress guard is shared so an operator restart and this
// reload can never overlap.
function reloadAiAfterEnroll(actorId, studentId) {
  if (!aiCameraRunning(aiProcess)) return; // not running the camera: nothing to reload
  if (aiRestartInProgress) {
    console.log('[AI:enroll-reload] skipped: a restart is already in progress');
    return;
  }
  aiRestartInProgress = true;
  (async () => {
    try {
      console.log('[AI:enroll-reload] restarting the recognition child so it picks up the new face');
      // Re-checked inside the async step: the child may have exited (operator
      // stop, crash) while this reload was being scheduled.
      if (!(aiProcess && aiProcess.exitCode === null)) return;
      // fullExit: the child must be FULLY ended (a standby child with its
      // camera open included; the guard above already skipped a waiting
      // standby child), so the fresh spawn loads the new face prints.
      await stopAiProcessAndWait({ fullExit: true });
      if (aiProcess && aiProcess.exitCode === null) {
        console.error('[AI:enroll-reload] the running child did not exit; not spawning a replacement');
        return;
      }
      // oweStart: the reload stands for a running AI; the fresh standby
      // child opens its camera by itself on the ready line.
      const { pid } = await startAiProcess(null, { oweStart: true });
      logAudit(actorId, 'ai.restart', studentId, { pid, reason: 'face-enrolled' });
      console.log(`[AI:enroll-reload] recognition child restarted, pid ${pid}`);
    } catch (e) {
      console.error('[AI:enroll-reload] failed (the enrollment itself was saved):', e.message);
    } finally {
      aiRestartInProgress = false;
    }
  })();
}

// POST /api/ai/enroll/complete - ask the helper to finalize the captures
// into one 512-float embedding, then write enrolled_students.json with EXACTLY
// the semantics of enroll_student.py (add_student / --overwrite): the entry
// for the same student (by UUID, or by name for an unlinked legacy entry)
// keeps its id and gets the embedding,
// class, timestamp and UUID refreshed; otherwise it is appended with
// max(existing ids)+1. Admin-only.
app.post('/api/ai/enroll/complete', requireAdmin, async (req, res) => {
  dropStaleEnrollSession();
  const { session_id } = req.body || {};
  if (!session_id) return res.status(400).json({ error: 'session_id required' });
  if (!enrollSession || enrollSession.id !== session_id) {
    return res.status(404).json({ error: 'No active enrollment session' });
  }
  touchEnrollSession(session_id);
  if (enrollSession.child.exitCode !== null) {
    enrollSession = null;
    return res.status(410).json({ error: 'Enrollment helper stopped; start again' });
  }
  const session = enrollSession;

  let finalizeRes;
  try {
    finalizeRes = await fetch(`http://127.0.0.1:${session.port}/finalize`, { method: 'POST' });
  } catch (_) {
    // Helper died before finalize could run.
    enrollSession = null;
    return res.status(410).json({ error: 'Enrollment helper stopped; start again' });
  }
  const finalizeData = await finalizeRes.json().catch(() => ({}));
  if (!finalizeRes.ok) {
    // 409 = not enough captures yet: relay the helper's error + counts.
    return res.status(finalizeRes.status).json(finalizeData);
  }

  // Contract: 200 { embedding: [512 floats], pose_embeddings: { pose: [512] },
  // captures }.
  const embedding = Array.isArray(finalizeData.embedding) ? finalizeData.embedding : null;
  if (!embedding || embedding.length !== 512 || embedding.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    return res.status(500).json({ error: 'Enrollment helper returned an invalid embedding' });
  }
  // Guided-pose prints from the helper's finalize answer: one 512-float
  // vector per banked pose (all five once the guided flow is done). Only
  // well-formed vectors under known pose names are kept; without any usable
  // print the record degrades to the average alone, which the recognition
  // loader already reads as front-only.
  const poseEmbeddings = {};
  if (finalizeData.pose_embeddings && typeof finalizeData.pose_embeddings === 'object') {
    for (const pose of ENROLL_POSE_ORDER) {
      const vec = finalizeData.pose_embeddings[pose];
      if (Array.isArray(vec) && vec.length === 512
          && vec.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        poseEmbeddings[pose] = vec;
      }
    }
  }
  const hasPoseEmbeddings = Object.keys(poseEmbeddings).length > 0;
  if (enrollSession !== session) {
    // The session was cancelled while finalize was in flight; discard the
    // embedding instead of writing it for a cancelled enrollment.
    try { fetch(`http://127.0.0.1:${session.port}/shutdown`, { method: 'POST' }).catch(() => {}); } catch (_) { /* already gone */ }
    return res.status(404).json({ error: 'No active enrollment session' });
  }

  let writeResult;
  try {
    writeResult = await withEnrollJsonLock(async () => {
      const dbPath = enrolledDbPath();
      // Same load rule as enroll_student.load_database: a missing file is an
      // empty database, and students must be a list.
      let db = { students: [] };
      if (fs.existsSync(dbPath)) {
        db = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
        if (!Array.isArray(db.students)) db.students = [];
      }
      const students = db.students;
      // Match on the Supabase UUID first. Fall back to the name ONLY for a
      // legacy entry that has no UUID link yet (it gets linked below), so
      // enrolling one child can never overwrite a namesake's embedding.
      let idx = students.findIndex((st) => st.student_uuid === session.studentId);
      if (idx === -1) {
        const target = session.studentName.trim().toLowerCase();
        idx = students.findIndex((st) => !st.student_uuid && (st.name || '').trim().toLowerCase() === target);
      }
      const enrolledAt = localEnrollTimestamp(new Date());
      let result;
      if (idx !== -1) {
        // enroll_student.py --overwrite branch: keep the id, replace the
        // embedding, refresh class + enrolled_at, and (re)link the Supabase
        // UUID (we always have one, so the link can never be erased here).
        const existing = students[idx];
        existing.embedding = embedding;
        // Guided enrollment: replace the per-pose prints with this
        // enrollment's set. Without any usable print from the helper (not
        // expected), drop the stale ones: a record must never mix a fresh
        // average with outdated pose vectors.
        if (hasPoseEmbeddings) {
          existing.pose_embeddings = poseEmbeddings;
        } else {
          delete existing.pose_embeddings;
        }
        existing.class = session.studentClass;
        existing.enrolled_at = enrolledAt;
        existing.student_uuid = session.studentId;
        result = { replaced: true, id: existing.id };
      } else {
        // add_student branch: max(id)+1, not count+1, so ids of removed
        // entries are never reissued.
        const newId = Math.max(...students.map((s) => Number(s.id) || 0), 0) + 1;
        const newStudent = {
          id: newId,
          name: session.studentName,
          class: session.studentClass,
          student_uuid: session.studentId,
          embedding,
          enrolled_at: enrolledAt,
        };
        // Guided enrollment: store the per-pose prints alongside the average
        // so recognition can match a turned face against the print captured
        // in that pose.
        if (hasPoseEmbeddings) {
          newStudent.pose_embeddings = poseEmbeddings;
        }
        students.push(newStudent);
        result = { replaced: false, id: newId };
      }
      // Same save rule as enroll_student.save_database: indent 2, raw UTF-8
      // (JSON.stringify leaves non-ASCII unescaped, matching
      // ensure_ascii=False). Written inside the lock so the whole
      // read-modify-write cycle is serialized, and via a temp file + rename
      // so a crash cannot leave the file truncated.
      writeJsonAtomic(dbPath, db);
      return result;
    });
  } catch (e) {
    console.error('[ai/enroll-complete] failed:', e);
    return res.status(500).json({ error: 'Failed to update enrolled_students.json' });
  }

  // Tell the helper to exit (best effort: it also exits by itself after
  // answering shutdown, and idles out after 5 minutes regardless), then
  // drop the session state.
  try { await fetch(`http://127.0.0.1:${session.port}/shutdown`, { method: 'POST' }); } catch (_) { /* already gone */ }
  enrollSession = null;
  logAudit(req.actor.id, 'face.enroll', session.studentId, { name: session.studentName });
  // The faces file just changed on disk and the recognition child reads it
  // only at startup: let a running child reload (fire and forget) and tell
  // the page so it can say so.
  const cameraReloading = !!(aiProcess && aiProcess.exitCode === null);
  // A classroom enrolment paused the camera program: it is started again by
  // the line after the next one (the flag is read before that clears it).
  const cameraRestarting = !!session.wasRunning;
  reloadAiAfterEnroll(req.actor.id, session.studentId);
  // Classroom flow: bring the paused camera program back when the enrolment
  // started with it running (the reload above only covers a running child;
  // at this point a classroom camera is stopped by design). Also removes
  // the preview file and stops the capture child.
  afterEnrollmentEnded(session);
  return res.json({
    success: true,
    replaced: writeResult.replaced,
    message: `Enrolled ${session.studentName}`,
    camera_reloading: cameraReloading,
    camera_restarting: cameraRestarting,
  });
});

// DELETE /api/ai/enroll/session - cancel the active browser-enrollment
// session: tell the helper to shut down (best effort, it also idle-exits on
// its own) and drop the session state. Admin-only like the other routes.
app.delete('/api/ai/enroll/session', requireAdmin, async (req, res) => {
  dropStaleEnrollSession(); // an idle session never lingers into this cancel
  const { session_id } = req.body || {};
  if (!session_id) return res.status(400).json({ error: 'session_id required' });
  if (!enrollSession || enrollSession.id !== session_id) {
    return res.status(404).json({ error: 'No active enrollment session' });
  }
  const session = enrollSession;
  enrollSession = null;
  try {
    await fetch(`http://127.0.0.1:${session.port}/shutdown`, { method: 'POST' });
  } catch (_) {
    // Helper already gone or unreachable: kill the child as a fallback.
    killTree(session.child);
  }
  // Shared end-of-enrollment hook: stop the classroom capture child, remove
  // its preview file, restart the camera program when it was paused.
  afterEnrollmentEnded(session);
  return res.json({ cancelled: true });
});

// GET /api/ai/enroll/progress - classroom-capture status for the active
// session (admin-only). The page polls it while the Python capture script
// feeds the helper: the fields are the helper's last /frame answer relayed
// by the capture script (verdict, counts, next_pose, pose_hint), flattened
// here, plus the capture error and the clock of the last progress line.
app.get('/api/ai/enroll/progress', requireAdmin, (req, res) => {
  dropStaleEnrollSession(); // an idle session is dropped before this read
  checkClassroomCaptureHealth(); // a silent classroom capture ends by itself
  const session_id = String(req.query.session_id || '');
  if (!enrollSession || enrollSession.id !== session_id) {
    return res.status(404).json({ error: 'No active enrollment session' });
  }
  touchEnrollSession(session_id); // the capture loop counts as activity
  const p = enrollSession.progress || {};
  return res.json({
    verdict: typeof p.verdict === 'string' ? p.verdict : null,
    det_score: typeof p.det_score === 'number' ? p.det_score : null,
    captures: typeof p.captures === 'number' ? p.captures : null,
    required: typeof p.required === 'number' ? p.required : null,
    next_pose: typeof p.next_pose === 'string' ? p.next_pose : null,
    pose_hint: typeof p.pose_hint === 'string' ? p.pose_hint : null,
    done: p.done === true || enrollSession.captureDone === true,
    error: enrollSession.captureError || null,
    last_frame_at: enrollSession.lastProgressAt || null,
  });
});

// GET /api/ai/enroll/ticket?session_id= - a short-lived pass-key for the
// enrolment stream (2026-12-21): the card's live picture is an <img>, and an
// img cannot send the usual Authorization header. Same scheme as
// /api/camera-ticket: the same STREAM_TICKET_SECRET and HMAC algorithm,
// signed through enrollStream.js so the signed message names this stream's
// purpose and the two streams' tickets are not interchangeable.
// Administrator-only (decision 2026-12-27: enrolment is an administrator
// feature; a teacher gets the same Admin-only refusal as every other
// enrolment route). Fails closed: without the secret no key is issued.
app.get('/api/ai/enroll/ticket', requireAdmin, (req, res) => {
  const secret = process.env.STREAM_TICKET_SECRET || '';
  if (!secret) {
    return res.status(503).json({ error: 'Stream pass-keys are not configured (STREAM_TICKET_SECRET is unset)' });
  }
  dropStaleEnrollSession(); // an idle session is dropped before this read
  const session_id = String(req.query.session_id || '');
  if (!session_id || !enrollSession || enrollSession.id !== session_id) {
    return res.status(404).json({ error: 'No active enrollment session' });
  }
  touchEnrollSession(session_id); // the stream mount counts as activity
  const exp = Math.floor(Date.now() / 1000) + enrollStream.TICKET_TTL_SECONDS;
  return res.json({
    // The card puts this straight into the img src (through aiUrl).
    url: `/api/ai/enroll/stream?session_id=${encodeURIComponent(session_id)}&exp=${exp}&sig=${enrollStream.signTicket(secret, exp)}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  });
});

// GET /api/ai/enroll/stream?session_id=&exp=&sig= - pipe the classroom
// capture's live MJPEG stream from the helper to the browser. The ticket
// replaces the Authorization header an <img> cannot send; the session must
// still be live. The helper's /stream answers the same multipart/
// x-mixed-replace body the recognition stream uses (and 503 with a plain
// sentence while no picture is fresh); that status and body are relayed, so
// the card's img errors and retries exactly as it does on any other failure.
app.get('/api/ai/enroll/stream', async (req, res) => {
  const secret = process.env.STREAM_TICKET_SECRET || '';
  if (!secret) {
    return res.status(503).json({ error: 'Stream pass-keys are not configured (STREAM_TICKET_SECRET is unset)' });
  }
  if (!enrollStream.verifyTicket(secret, req.query.exp, String(req.query.sig || ''))) {
    return res.status(403).json({ error: 'Invalid or expired stream ticket' });
  }
  dropStaleEnrollSession();
  const session_id = String(req.query.session_id || '');
  if (!enrollSession || enrollSession.id !== session_id) {
    return res.status(404).json({ error: 'No active enrollment session' });
  }
  touchEnrollSession(session_id); // the stream counts as activity
  const bridgeKey = process.env.AI_BRIDGE_KEY || '';
  if (!bridgeKey) {
    return res.status(503).json({ error: 'The AI bridge key is not configured (AI_BRIDGE_KEY is unset)' });
  }
  const session = enrollSession;
  // AbortSignal on the response's close: the browser leaving (navigation,
  // reload, unmount) must end the fetch to the helper at once, or the
  // helper would keep one stream thread per forgotten connection.
  const upstreamAbort = new AbortController();
  res.on('close', () => upstreamAbort.abort());
  let upstream;
  try {
    upstream = await fetch(`http://127.0.0.1:${session.port}/stream`, {
      method: 'GET',
      headers: { 'X-PRISM-Key': bridgeKey },
      signal: upstreamAbort.signal,
    });
  } catch (_) {
    // The helper died between the liveness check above and this call.
    if (enrollSession && enrollSession.id === session.id) enrollSession = null;
    return res.status(410).json({ error: 'Enrollment helper stopped; start again' });
  }
  const contentType = String(upstream.headers.get('content-type') || '');
  if (!upstream.ok || !contentType.startsWith('multipart/x-mixed-replace')) {
    // The helper's own answer (403 key refusal, 503 no fresh picture yet):
    // relay status and body so the img errors and the reason stays readable.
    const body = await upstream.text().catch(() => '');
    return res.status(upstream.status).set('Content-Type', contentType || 'application/json').send(body);
  }
  res.status(200);
  res.set('Content-Type', contentType);
  res.set('Cache-Control', 'no-cache, no-store, private, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.flushHeaders();
  // undici's fetch body is a web stream: wrap it for pipe. An upstream
  // error must never crash the process (an 'error' event with no listener
  // would), and the res 'close' handler above aborts the fetch on leave.
  const { Readable } = require('stream');
  Readable.fromWeb(upstream.body)
    .on('error', () => { try { res.destroy(); } catch (_) { /* already gone */ } })
    .pipe(res);
});

// ── Attendance notices to parents: in-process scheduler ────────────────────
// The Express process is long-lived, so this top-level 60s interval is the
// whole scheduler (no OS cron, no extra process). Every tick hands over to
// attendanceNotices.runNotices(), which reads its settings fresh from
// app_settings id=1 (the two switches and their times) and is idempotent,
// so the interval is just the one-minute drumbeat: a mark made after the
// time, or a later correction, is noticed on the next tick. noticesInFlight
// guarantees only one run is ever in flight. A tick that sent nothing stays
// silent; a tick that did something logs one [notices] line with the
// returned fields.
let noticesInFlight = false;
setInterval(() => {
  if (noticesInFlight) return;
  noticesInFlight = true;
  (async () => {
    try {
      const r = await attendanceNotices.runNotices();
      if (r && (r.autoAbsent > 0 || r.corrected > 0
        || r.late.bells + r.late.emails + r.absent.bells + r.absent.emails > 0)) {
        console.log(`[notices] day=${r.day} autoAbsent=${r.autoAbsent} late.bells=${r.late.bells} late.emails=${r.late.emails} absent.bells=${r.absent.bells} absent.emails=${r.absent.emails} corrected=${r.corrected}`);
      }
    } catch (e) {
      console.warn('[notices] scheduler tick failed (will retry next tick):', e.message);
    } finally {
      noticesInFlight = false;
    }
  })();
}, 60 * 1000);

// ── Start Server ─────────────────────────────────────────────────────────────
reconcileAiPid(); // reclaim any AI child orphaned by a previous server run
app.listen(PORT, () => {
  console.log('');
  console.log('═══════════════════════════════════════════════════');
  console.log('  PRISM-AI Backend API Server');
  console.log(`  Running on: http://localhost:${PORT}`);
  console.log('');
  console.log('  Endpoints:');
  console.log('    GET  /api/health            → Server status');
  console.log('    GET  /api/attendance         → All live data');
  console.log('    POST /api/attendance         → AI sends data');
  console.log('    GET  /api/engagement/summary → Day engagement summaries (staff)');
  console.log('    GET  /api/engagement/risk    → Rolling risk scores (staff)');
  console.log('    GET  /api/engagement/trends  → Student risk trends (staff)');
  console.log('    GET  /api/engagement/daily      → Engagement day line (staff)');
  console.log('    GET  /api/engagement/classes    → Class comparison (staff)');
  console.log('    GET  /api/engagement/intraday   → Day timeline buckets (staff)');
  console.log('    GET  /api/engagement/emotions   → Feeling counts (staff)');
  console.log('    GET  /api/engagement/attendance → Attendance vs attention (staff)');
  console.log('    POST   /api/admin/users      → Create user  (admin)');
  console.log('    PATCH  /api/admin/users/:id  → Update user  (admin)');
  console.log('    DELETE /api/admin/users/:id  → Delete user  (admin)');
  console.log('    GET    /api/admin/users/list → List users + emails (admin)');
  console.log('    GET    /api/notices/mode     → Email sending mode (admin)');
  console.log('    GET    /api/ai/process       → AI child process state');
  console.log('    DELETE /api/ai/process       → Force-kill orphan AI (admin)');
  console.log('    GET    /api/ai/enrolled      → Face-enrollment list (staff)');
  console.log('    POST   /api/ai/start         → Start Python AI (admin/teacher)');
  console.log('    POST   /api/ai/stop          → Stop Python AI  (admin/teacher)');
  console.log('    POST   /api/ai/restart       → Restart Python AI (admin/teacher)');
  console.log('    POST   /api/ai/enroll        → Enroll a face   (admin)');
  console.log('    POST   /api/ai/enroll/session → Start browser enroll (admin)');
  console.log('    POST   /api/ai/enroll/frame   → Browser enroll frame (admin)');
  console.log('    POST   /api/ai/enroll/complete → Finish browser enroll (admin)');
  console.log('    DELETE /api/ai/enroll/session → Cancel browser enroll (admin)');
  console.log('    GET    /api/ai/enroll/progress → Classroom capture status (admin)');
  console.log('    GET    /api/ai/enroll/ticket   → Enrolment stream pass-key (admin only)');
  console.log('    GET    /api/ai/enroll/stream   → Classroom capture live stream (ticket)');
  console.log('    GET    /api/ai/device/ticket   → Take this device\'s camera (teacher)');
  console.log('    POST   /api/ai/device/frame    → Browser camera frame (teacher)');
  console.log('    DELETE /api/ai/device/session  → Release this device\'s camera (teacher)');
  console.log('═══════════════════════════════════════════════════');
  console.log('');
  console.log('Waiting for AI face recognition data...');
});
