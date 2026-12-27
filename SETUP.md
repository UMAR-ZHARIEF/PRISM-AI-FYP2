# PRISM-AI — Fresh Machine Setup

This guide takes a brand-new machine from `git clone` to a working system:
web dashboard, Express bridge, Supabase database, and the Python
face-recognition service streaming live from a webcam.

> **Security note — this repo is public.** Every key/URL below is a
> placeholder. Never paste real Supabase keys (especially the **secret**
> key) into any committed file. The real env files (`.env`, `.env.local`)
> are gitignored; only the `.example` files are committed.

## Architecture (what you are about to run)

```
Browser ── React + Vite dev server (:5173)
              │  /api proxied ──────────► Express bridge (:3001) ──► hosted Supabase
              │                              │                       (PostgreSQL + Auth + RLS)
              │  /stream proxied ─────────► Python edge AI (127.0.0.1:5174)
              │                              (InsightFace SCRFD + ArcFace, GPU)
              └── Camera page Start/Stop ──► bridge opens/closes the camera in a ready Python process
```

- The **Python edge AI** owns the chosen camera exclusively (a webcam
  number or a stream address, chosen on the Camera page), serves an
  annotated MJPEG stream on `127.0.0.1:5174/stream`, and POSTs recognized
  students to the bridge (`/api/attendance`) every 10 seconds.
- The **Express bridge** (`server/server.js`, port 3001) receives detections,
  persists them to Supabase, and is the only place the Supabase **secret**
  key lives.
- The webcam, the Python service, and the Express bridge must all run on the
  **same machine**. You do not start Python by hand — a teacher
  starts/stops it from the web app's Camera page.
- `ai-service/edge/enrolled_students.json` (face embeddings — biometric data)
  is **gitignored**. A fresh clone has **no enrolled faces**; you enroll them
  later via Admin Panel → Face Registration.

## Prerequisites

| Tool | Version | Why |
|---|---|---|
| Node.js + npm | **20 LTS or newer** | Vite 8 requires a recent Node (no `engines` field is declared, but older Node will fail). Also runs the bridge and the seeder. |
| Python | **3.11** (project venv was built with 3.11.9) | InsightFace + OpenCV edge service. |
| Git | any recent | clone the repo. |
| A webcam, or a camera stream address | any | only needed for the AI/camera features. |
| A GPU | DirectX 12-capable (Windows: NVIDIA/AMD/Intel, incl. integrated) or NVIDIA CUDA (Linux) | **required for the AI camera service only** — it refuses to start without one ("Incompatible hardware — GPU required"; no CPU fallback). The web app itself runs on anything. |
| A Supabase account | free tier is fine | hosted PostgreSQL + Auth. Create a new project at <https://supabase.com> before step 5. |
| Internet | once, at first AI start | auto-downloads the InsightFace `buffalo_l` model pack (~280 MB). |

Check your versions:

```powershell
node --version    # want v20.x or newer
py -3.11 --version    # Windows launcher; on macOS/Linux: python3.11 --version
git --version
```

## Clone

```powershell
git clone https://github.com/UMAR-ZHARIEF/PRISM-AI-FYP2.git
cd PRISM-AI-FYP2
```

Repo layout you will touch during setup:

```
PRISM-ai--web/    React frontend (note the double hyphen in the folder name)
server/           Express bridge
scripts/          one-shot Supabase demo-data seeder
ai-service/edge/  Python face recognition + enrollment
supabase/         SQL migrations + seed
```

## 1) Frontend install

React 19 + Vite 8, with supabase-js, recharts, jspdf, papaparse.

```powershell
cd PRISM-ai--web
npm install
cd ..
```

(Lockfiles are committed, so `npm ci` also works if you want exact versions.)

Available scripts: `npm run dev` (dev server), `npm run build`,
`npm run lint`, `npm run preview`.

## 2) Server install

Express 5 bridge with @supabase/supabase-js, cors, dotenv.

```powershell
cd server
npm install
cd ..
```

Started later with `npm start` (which runs `node server.js`). The port is
fixed at **3001**.

## 3) Seeder install

Small ESM Node project used once to load demo data into Supabase.

```powershell
cd scripts
npm install
cd ..
```

## 4) Python venv + requirements

The bridge expects the venv at exactly `ai-service/edge/venv`, so do not
rename or relocate it. It starts the interpreter itself: on Windows it reads
the real interpreter from `venv/pyvenv.cfg` and starts it directly with a
small bootstrap that adds the venv's packages, so every camera program is
ONE process (without a readable `pyvenv.cfg` it falls back to
`venv\Scripts\python.exe`, which runs two processes); on macOS/Linux it
starts `venv/bin/python`.

**Windows (PowerShell):**

```powershell
cd ai-service\edge
py -3.11 -m venv venv
.\venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
cd ..\..
```

If `Activate.ps1` is blocked by execution policy, either run
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or skip
activation and call the venv directly:
`.\venv\Scripts\python.exe -m pip install -r requirements.txt`.

**macOS / Linux:**

```sh
cd ai-service/edge
python3.11 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
cd ../..
```

`requirements.txt` pulls `insightface>=0.7.3`, `opencv-python`, `numpy`,
`requests`, `Pillow`, and a **GPU** onnxruntime build — `onnxruntime-directml`
on Windows (works on any DirectX 12 GPU: NVIDIA, AMD, or Intel integrated) or
`onnxruntime-gpu` on Linux (needs NVIDIA CUDA 12 + cuDNN 9). The AI service
**requires a GPU** and refuses to start with
`Incompatible hardware — GPU required` if no CUDA/DirectML provider is
available; there is deliberately no CPU fallback. macOS has neither CUDA nor
DirectML, so a Mac cannot be the camera machine (the web app still runs).
Under DirectML the face detector runs at its native 640x640 input (other
sizes crash the DirectML provider) — the service adjusts this automatically
and logs the override.
If pip tries to compile InsightFace's C++ extension on Windows and fails,
install the "Microsoft C++ Build Tools" (Visual Studio Build Tools) and
re-run the `pip install`.

## 5) Environment files

Two files must be created; both are gitignored. Copy the committed examples:

```powershell
Copy-Item PRISM-ai--web\.env.local.example PRISM-ai--web\.env.local
Copy-Item server\.env.example server\.env
```

(macOS/Linux: `cp PRISM-ai--web/.env.local.example PRISM-ai--web/.env.local`
and `cp server/.env.example server/.env`.)

Then fill in the values from your Supabase dashboard:
**Project Settings → API**.

**`PRISM-ai--web/.env.local`** — frontend. Uses the *publishable* (anon) key,
which is safe to expose to browsers because Row Level Security enforces
access:

```ini
VITE_SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR-ANON-PUBLISHABLE-KEY
```

**`server/.env`** — bridge. Uses the **secret** key (`sb_secret_...`, the new
name for the old `service_role` key). It **bypasses RLS entirely**:

```ini
SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
SUPABASE_SECRET_KEY=sb_secret_YOUR-SECRET-KEY
AI_BRIDGE_KEY=a-long-random-string
STREAM_TICKET_SECRET=another-long-random-string
```

Make up the last two values yourself. `AI_BRIDGE_KEY` is required for the
camera: without it **Start AI** cannot open the camera and the server rejects
detections. The server passes it to the Python program, so set it only here.
`STREAM_TICKET_SECRET` protects the live picture: if it is empty, anyone who
can reach the stream address can view it, and Face Registration's live
picture does not work. The other settings in `server/.env.example` (email
digest, camera source) are optional.

> **WARNING:** never commit these files, never paste the secret key into
> chat, screenshots, logs, or frontend code. Treat it like a root database
> password. `.gitignore` already excludes `.env`, `.env.local`,
> `server/.env`, and `scripts/.env`.

The server reads `server/.env` via `dotenv` from its working directory, so
always start it from inside `server/`.

## 6) Database setup (migrations + seed)

Run the SQL by hand in the Supabase dashboard (**SQL Editor → New query**,
paste the whole file, **Run**):

1. Run **every** `.sql` file in `supabase/migrations/`, one at a time, in
   filename order. Start with `0001_initial_schema.sql` and do not stop
   before the last file in the folder. The numbers `0003` and `0005` are
   each used by two files; run both. [`supabase/README.md`](supabase/README.md)
   says what each file does.
2. Then run `supabase/seed.sql` — reference data: 6 years, 6 KSSR subjects,
   30 class sections.

Verify in **Table Editor**: `years` has 6 rows, `subjects` 6, and
`class_sections` 30.

Files that need care, mostly when you update a database that is already in
use:

- `0006_remove_assistant_teacher_scoping.sql` deletes the account
  `rina@prismai.edu` (the old assistant), if it exists.
- `0026_lock_user_roles.sql`: update `server/server.js` to the current
  version and restart the server **before** running it. With an older
  server, every user added in the Admin Panel becomes a parent.
- `0027_emotion_four_class_labels.sql`: without it the database refuses the
  current emotion model's labels.
- `0028_policy_four_feeling_labels.sql`: every user must accept the privacy
  policy again, and feeling readings pause for each child until a parent
  agrees to the new biometric notice. Attendance is not affected.

**Re-running an old file can undo newer ones.** For example, `0001` brings
back the sign-up rule that `0026` replaces, and older access rules that later
files tightened. If you re-run a file, re-run every later file too, in order,
and do not stop part-way. One exception: `0009` fails once readings with the
four new labels are stored; skip it then, because `0027` includes its labels.

### Problems to watch for on a new database

A complete setup from an empty database has not been tested. Two problems
were found by reading the SQL. `0029` and `0030` are meant to fix them, but
have not been run on a real database yet:

- **Policy versions** (`0029_policy_initial_dates.sql`).
  `0003_consent_and_policies.sql` dates terms 1.0.0 and biometric 1.0.0 at
  the moment you run it, which is later than the fixed dates of the newer
  versions. Without `0029`, the database treats 1.0.0 as current, so the app
  keeps asking users to accept the terms and stores no feeling readings.
- **Table permissions** (`0030_data_api_grants.sql`). Without it, requests
  may fail with `42501 permission denied`, depending on the project's default
  grants. Do not fix that error with a blanket grant to `authenticated` after
  `0026`: it would let users change their own role again.

### Demo data (optional but recommended)

`scripts/migrate-mock-data.mjs` creates real `auth.users` for all 43 mock
staff and ~90 parents and populates every domain table (students,
attendance, events, notifications, ...). It is idempotent — safe to re-run.
You must set `STAFF_PASSWORD`: the seeder stops without it, and it becomes the
password of every demo staff account. Full details are in
[`scripts/README.md`](scripts/README.md).

```powershell
cd scripts
$env:SUPABASE_URL = "https://YOUR-PROJECT-REF.supabase.co"
$env:SUPABASE_SECRET_KEY = "sb_secret_YOUR-SECRET-KEY"
$env:STAFF_PASSWORD = "choose-a-temporary-password"
node migrate-mock-data.mjs
cd ..
```

(macOS/Linux: `export SUPABASE_URL=...` etc., then `node migrate-mock-data.mjs`.)

### No demo data? Create one admin by hand

The app requires signing in, and starting the AI requires an **admin or
teacher**. If you skipped the seeder:

1. Supabase dashboard → **Authentication → Users → Add user** (email +
   password, auto-confirm).
2. The `on_auth_user_created` trigger creates a `profiles` row with the
   default role `parent`. Promote it in the SQL Editor:

```sql
update public.profiles
set role = 'admin'
where id = (select id from auth.users where email = 'you@example.com');
```

## 7) Run it

**Terminal 1 — Express bridge:**

```powershell
cd server
npm start
```

**Terminal 2 — Vite dev server:**

```powershell
cd PRISM-ai--web
npm run dev
```

**Then start the AI from the browser** (the bridge spawns the Python process
for you — it is not a third terminal):

1. Open <http://localhost:5173> and sign in as a teacher.
2. Go to **Dashboard → Camera** (`/dashboard/camera`).
3. Click **Start AI**. On the very first start, InsightFace downloads the
   `buffalo_l` model pack (~280 MB) into `%USERPROFILE%\.insightface`
   (`~/.insightface` on macOS/Linux) — needs internet once; the download is
   shared across all projects on the machine, so later starts are fast.
4. The annotated live feed appears on the Camera page (Vite proxies
   `/stream` to the Python MJPEG server on `127.0.0.1:5174`).

Stop the AI with the **Stop AI** button on the same page.

### The ready camera program

The recognition program loads its face models once and then stays ready with
its camera closed; the back end starts it with `PRISM_STANDBY=1` (see the
Camera program contract at the end). **Start AI** opens only the camera and
**Stop AI** closes only the camera: the program stays in memory (about
1 GB), so a Start shows a picture in a few seconds. The first Start after
the back end itself starts still loads the models (about 20 s), and
**Restart AI** ends the program and reloads everything. A crash brings the
program back ready with the camera closed, so one Start is needed after a
crash. The face prints are reloaded at every camera open, so a face enrolled
while the program waits ready needs no restart.

### Choosing the camera

The camera the service uses is chosen on the Camera page, not in a file. The
**Camera** card shows the camera in use. An administrator picks a connected
camera from the list, or chooses **Another camera (stream address)** and
types the address, then presses **Save camera**. The list is read from the
connected camera devices of the computer without opening any camera; its
numbers follow the order the computer lists them, and a stream address can
always be typed instead. Teachers see the camera in use only.

The same choice is still read from the line `CAMERA_INDEX` in `server/.env`,
which the page rewrites; the line holds a webcam number or any stream
address, written without quotes. A camera that is really running (or an open
classroom capture) still blocks the change with the advice to stop it first;
a ready program waiting with its camera closed does not block it, and the
back end ends that ready program after the save, so the next Start uses the
new camera.

### When the camera gives no picture

The camera program walks the camera routes the computer offers for the
chosen camera, about one second each: the first route that reaches 25
pictures a second is kept at once, slower passing routes are remembered
(from 5 pictures a second for a webcam number, 1 for a stream address), and
the best of them is reopened when no route reaches 25, so a Start takes a
few seconds longer. A camera that just woke can open with a black picture:
the walk is tried again after 2 s, up to three rounds, inside the same
Start. When no route delivers, the program ends with one plain sentence
that the Camera page shows (for example: camera 0 is connected but gives no
picture; check the lens cap, the light and the cable, then unplug it and
plug it in again).
The back end then tries again by itself twice, ten seconds apart, and after
that it shows the sentence and waits for the user.

### The live picture

The camera is read on its own thread that keeps only the newest picture, so
no picture waits in a queue. The program asks the camera for 30 pictures a
second where the camera allows it and never forces the resolution. Once a
second it writes a line starting with `[FEED]` into the back end log with
the rate, the delay from the camera read to the published picture and the
brightness of the picture. Each picture of the live stream carries the
moment it was read in a header `X-Captured-At`, which is how the delay is
measured from the browser (arrival time minus that value; the target is
under one second). Each picture is sent as one piece with Nagle's algorithm
off, so a picture never waits for the network to bundle it with the next
one. The script `measure-stream-delay.cjs` measures the delay two ways,
directly from the camera program's own port and through the website's
proxy: it signs in, reads ten stream parts on each way and prints the
average, shortest and longest delay and the picture sizes; it never starts
or stops anything and never opens a camera.

### Starting again after a stop

Windows can keep a stopped camera program on its list for minutes while it
still holds the camera. A Start pressed during that time is refused with a
sentence, and the camera program starts by itself the moment the camera is
free; nobody ends a process or restarts the back end by hand.

### Enrolment from the classroom camera

While a face enrolment from the classroom camera is open, the recognition
camera program stays off, Start AI is refused with a sentence that names the
enrolment, and the camera program comes back by itself when the enrolment
ends.

The enrolment card (the administrator's Admin Panel, Face Registration tab)
shows the live classroom camera in the card itself: a live stream with the
wanted pose, the arrow and the capture counter drawn on the picture, so the
person in front of the camera and the administrator read the same words from
the same page. Enrolment is an administrator feature only: the teacher's
Camera page has no enrolment card and is for attendance and feelings only. A
helper program keeps only the newest picture in memory and serves it;
nothing is written to disk and no window opens.

### Security software

A security product that guards the webcam must allow the program file that
runs the camera program once; on Windows that file is the Python interpreter
named in `ai-service/edge/venv/pyvenv.cfg` (the Python installed on the
computer), which the back end starts directly so the camera program is one
process. Without a readable `pyvenv.cfg` the venv's own launcher starts
instead.

### Enrolling faces (needed before anyone can be recognized)

A fresh clone recognizes nobody — `enrolled_students.json` is gitignored.
To enroll:

1. **Stop the AI first** if its camera is running (both grab the same
   camera; the bridge refuses enrollment with
   `Stop the AI service first before enrolling` while the camera is open).
   A ready program that only waits with its camera closed does not block
   enrollment.
2. Sign in as an **admin** (enrollment is admin-only, unlike Start/Stop).
3. **Dashboard → Admin Panel → Face Registration**, pick the student, and
   follow the capture window (press `c` to capture).
4. Start the AI again (a program waiting ready with its camera closed needs
   no restart: it reloads the face prints at the next camera open).

## 8) Smoke test checklist

Run through these in order; each proves one layer works.

- [ ] <http://localhost:5173> loads the landing page.
- [ ] Bridge health: returns `"supabaseEnabled": true` (if `false`, fix
      `server/.env` and restart the server):

  ```powershell
  Invoke-RestMethod http://localhost:3001/api/health
  # macOS/Linux: curl http://localhost:3001/api/health
  ```

  (Also reachable through the Vite proxy at
  <http://localhost:5173/api/health>.)
- [ ] You can sign in and reach `/dashboard/camera`.
- [ ] Clicking **Start AI** brings up the annotated camera stream (an FPS/
      faces HUD is drawn on the frames; the first Start after a back end
      start loads the models, about 20 s, every later one only opens the
      camera).
- [ ] With at least one face enrolled, stand in front of the camera: within
      ~10 seconds (the Python service POSTs on a 10 s interval) the student
      lands in the **Detected Students** list on the Camera page.
      Unrecognized faces show as red "Unknown" boxes on the stream but are
      never sent to the list — only enrolled students are.

## Troubleshooting

**Zombie `python.exe` holds the camera / port 5174.** If the AI was killed
uncleanly (server crash, closed terminal), a leftover Python process can keep
the webcam and the stream port for a few minutes. You do not kill it by hand:
the bridge watches the real process list, the Camera page says the camera is
still releasing, and the camera program starts by itself the moment the old
one is gone. If the wait stretches into many minutes, unplug the camera and
plug it in again. (macOS/Linux, where this watch does not run:
`pkill -f face_recognition.py`.)

**Port already in use (3001 / 5173 / 5174).** Find the owner and kill it:

```powershell
Get-NetTCPConnection -LocalPort 3001,5173,5174 -State Listen |
  Select-Object LocalPort, OwningProcess
Get-Process -Id <PID-from-above>
Stop-Process -Id <PID-from-above> -Force
```

**Supabase project paused (free tier).** Free-tier projects pause after
roughly a week of inactivity. Symptoms: DNS errors like "no such host" for
`YOUR-PROJECT-REF.supabase.co`, or the app stuck on a loading spinner.
Fix: open the Supabase dashboard and click **Restore/Resume** on the
project, then reload the app.

**"Incompatible hardware — GPU required" when starting the AI or enrolling.**
The machine has no usable GPU execution provider. The Python service checks
for CUDA/DirectML at startup and refuses to run on CPU by design. Fixes:
on Windows make sure the venv has `onnxruntime-directml` (not plain
`onnxruntime`) and the machine has a DirectX 12 GPU with a working driver;
on Linux install `onnxruntime-gpu` plus NVIDIA CUDA 12 + cuDNN 9. Run the
camera service on a GPU machine — the web app and bridge can stay anywhere.

**First Start AI hangs or fails on the model download.** The `buffalo_l`
download needs outbound internet; corporate firewalls/proxies can block it.
Retry on an open network. If a partial download got corrupted, delete
`%USERPROFILE%\.insightface\models\buffalo_l` and start the AI again.

**"Python venv not found" when clicking Start AI.** The bridge could not
find `ai-service/edge/venv`. Redo step 4 (the venv must be named `venv` and
live inside `ai-service/edge`).

**Camera won't open, or low-resolution webcams.** The code walks every
camera route the computer offers (DirectShow, MSMF and the default backend),
about one second each, and keeps the first that reaches 25 pictures a
second (the best slower one is reopened when none is that fast); it does not
force a resolution, so low-resolution webcams
keep their native one (forcing 1280x720 breaks low-res cameras such as a
640x480 webcam's default 640x480). If no route delivers: close every other
app using the camera (including a leftover enrollment window), check Windows
Settings → Privacy → Camera allows desktop apps, and make sure no zombie
`python.exe` is holding it (see above). What the page shows in that case is
described under "When the camera gives no picture" above.

**Enrollment returns "Stop the AI service first before enrolling".** The
recognition camera is open, and enrollment cannot share it. Stop the AI (in
standby that closes only the camera), enroll, then start it again; a program
waiting ready with its camera closed does not refuse.

**`pip install` fails with `SSL: CERTIFICATE_VERIFY_FAILED` (self-signed
certificate in certificate chain).** Antivirus/web filters that intercept
HTTPS break pip, because pip trusts only its own bundled CA list (not the
Windows certificate store where the filter registered its root). Workaround:

```powershell
pip install --trusted-host pypi.org --trusted-host files.pythonhosted.org -r requirements.txt
```

**Seeder fails with `cannot read public.years` / missing class_sections.**
The migrations or `seed.sql` were not applied (step 6). Apply them and
re-run; the seeder is idempotent. More cases in `scripts/README.md`.

## Camera program contract (developer notes)

The camera program is the Python process the bridge starts and keeps for the
Camera page. The back end starts it with `PRISM_STANDBY=1`: the program
loads its face models once and then waits ready with its camera closed, so
Start AI and Stop AI only open and close the camera. The program reports
itself with machine lines:

- `[STANDBY] ready`: models loaded, camera closed, waiting for a start.
- `[STANDBY] camera open <route> <fps>` right after a successful open.
- `[STANDBY] camera closed` after a clean close.
- `[STANDBY] camera silent` when the camera stops delivering frames: the
  camera is closed and the program waits ready again.
- `[STANDBY] faces reloaded` at every camera open: the face prints are read
  again, so an enrolment made while the program waits ready needs no
  restart.
- `[CAMERA_ERROR] <sentence>` when an open fails; the sentence after the tag
  is what the Camera page shows. In standby the program does not end: it
  waits ready again and the back end retries it (twice, ten seconds apart).
- `[TIME] <label> <seconds>`: the program's own timings (models loaded,
  camera open, first picture).

While the camera is closed the program still serves its own stream port,
behind the `X-PRISM-Key` header (the same bridge key the back end uses):

- `POST /camera/start`: 202 at once; the camera opens inside the program.
  409 when the camera is already open or opening.
- `POST /camera/stop`: 200 after the camera is really closed (at most 8 s);
  409 when it is already closed. A release that hangs ends the program.
- `GET /status`: `{"standby": true, "camera": "closed" | "opening" |
  "open" | "closing"}`.
- `POST /shutdown`: ends the whole program; used by Restart AI and when the
  back end itself ends.

A real exit keeps the old codes: exit 5 after a `[CAMERA_ERROR] ` line when
a program without standby cannot open the camera or gets no picture, exit 4
when the camera goes silent. The back end never auto-restarts a camera-error
end the way it restarts a crash: it retries the same camera by itself twice,
ten seconds apart, and after that it shows the program's sentence and waits
for the user. The retries never count against the crash auto-restart circuit
breaker. A Stop is never undone by a self-retry: retries only follow a
camera error. A Start asked while the camera is still releasing is honoured
by itself when the camera frees, after a stop, after an enrolment and after
a camera error. And a Start owed to a starting program is honoured by
itself: a fresh standby program cannot be asked to open its camera while it
is still loading its models, so when the spawn came from a user Start or
Restart, the enrolment come-back or a camera retry, the back end asks the
moment the program reports ready; nobody presses Start twice (a crash
auto-restart owes nothing, since nobody asked for a running camera).

On Windows the back end starts the real interpreter, read from
`ai-service/edge/venv/pyvenv.cfg`, directly: `-S -u` and a four-line
bootstrap that adds the venv's packages, so every camera program is ONE
process; without a readable `pyvenv.cfg` it falls back to the venv's
launcher (two processes). On macOS/Linux the venv's interpreter is started
directly as before.

The camera is whatever `CAMERA_INDEX` holds. The back end reads the last
`CAMERA_INDEX=` line in `server/.env`; without that line it uses the
environment variable of the same name; without that, camera 0. The value is
a webcam number or a stream address, written without quotes.

Two routes serve the Camera page:

- `GET /api/camera` (any signed-in staff member): returns the camera in use
  with its password hidden, the list of connected cameras, and whether the
  signed-in user may edit (administrators only).
- `PUT /api/camera` (administrator only, body `{ value }`): the value is a
  webcam number or an rtsp, rtsps, http or https address. It answers 400
  when the value is invalid and 409 while a camera is really running (open
  or opening) or a classroom capture is active; after a save it ends a ready
  program so the next Start uses the new camera.

Two routes serve the enrolment card's live classroom picture (the classroom
capture program draws the overlay and a helper program serves it from
memory):

- `GET /api/ai/enroll/ticket` (administrator only; enrolment is an
  administrator feature, so a teacher is refused): a short-lived pass-key
  for the enrolment stream, because an image tag cannot send a sign-in
  header.
- `GET /api/ai/enroll/stream`: the live classroom-capture picture, relayed
  from the helper program; the pass-key is checked first (and the pass-key
  comes only from the administrator-only ticket route).
- `GET /api/admin/export/attendance.csv` (administrator only): every
  attendance record between the `from` and `to` dates (YYYY-MM-DD, empty
  dates mean the last 30 days up to today), every class, no row cap; this is
  the file the Admin Panel's Exports tab downloads.
