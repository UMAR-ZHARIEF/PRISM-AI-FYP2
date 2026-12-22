"""
PRISM-AI Edge Service: Classroom-camera enrollment capture loop.

Drives an enrollment from the camera the recognition uses: the CAMERA_INDEX
environment variable (a webcam number or any stream address). Express spawns
this script beside the enrollment helper (enroll_server.py) after pausing the
recognition child, so exactly one reader of the camera exists at a time.

Wire protocol with Express (stdout, one line each, UTF-8):
  - one JSON progress line per loop: the helper's /frame answer plus "t"
    (seconds since start). Express keeps the last line as session progress.
  - CAPTURE_STOPPED             the back end closed our stdin (its stop signal).
  - CAPTURE_DONE                all captures banked; exit 0.
  - CAPTURE_ERROR <one line>    failure; the exit code says which step.
Exit codes: 0 done, 1 unexpected error, 2 no CAMERA_INDEX configured,
3 camera could not be opened or stopped delivering pictures, 4 helper unreachable.

Privacy stance (same as the helper): frames exist in RAM only; nothing is
ever written to disk. The old still preview file is gone: the enrolment card
now watches the helper's live /stream route, so the page shows the same
picture and prompts in one place, without a separate window or a polled
file.

Usage (spawned by Express with the venv Python):
    enroll_capture_classroom.py --helper-port <port>
(--preview-file is still accepted, with a value or without: an older back
end that has not been restarted yet still passes it, and an unknown
argument would end the spawn at once. It is never used: nothing is written.)

The camera itself is never passed on the command line: CAMERA_INDEX may
carry credentials, and command lines are visible in process listings.
"""

import argparse
import base64
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

# Force UTF-8 stdout so the JSON lines survive being spawned by Node.js on
# Windows (the default cp1252 codepage cannot encode every character). Same
# pattern as enroll_server.py and face_recognition.py.
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass  # older Pythons or unusual stream types; best effort

LOOP_SECONDS = 0.7        # one frame handed to the helper every 0.7 s
PREVIEW_WIDTH = 640       # frames are shrunk to this width before upload
JPEG_QUALITY = 85         # the /frame upload's encoder quality (unchanged)
STREAM_JPEG_QUALITY = 80  # the live overlay stream's encoder quality
STREAM_MAX_WIDTH = 1280   # the stream frame is at most this wide, the same
                          # ceiling the recognition stream applies
PREVIEW_SEND_MAX_PER_SECOND = 30  # at most this many stream posts a second
PREVIEW_SEND_MIN_PER_SECOND = 15  # at least this many: the newest picture is
                                  # repeated while no newer frame has arrived
PREVIEW_POST_TIMEOUT_SECONDS = 2  # one stream post may wait this long, on
                                  # the sender thread only: the capture loop
                                  # never waits with a stream post
HELPER_TIMEOUT_SECONDS = 3   # a healthy helper answers within a few hundred milliseconds
HELPER_MAX_MISSES = 5     # helper unreachable this many loops in a row: give up
FIRST_FRAME_WAIT_SECONDS = 20   # no picture at all this long after the camera opened: give up
FRAME_MAX_AGE_SECONDS = 12      # the newest picture older than this: the camera stopped delivering
READ_JOIN_TIMEOUT_SECONDS = 12  # wait this long for a read in flight before the camera is released
MAX_RUN_SECONDS = 5 * 60  # hard self-exit so a stuck loop can never linger
BOX_COLOR = (0, 255, 0)   # plain rectangle drawn on the overlay frame


class CaptureError(Exception):
    """A failure that must reach Express as one CAPTURE_ERROR line.

    code is the process exit code (the list is in the module docstring).
    """

    def __init__(self, message, code=1):
        super().__init__(message)
        self.code = code


def one_line(exc):
    """Collapse an exception to a single stdout-safe line."""
    text = str(exc).strip() or exc.__class__.__name__
    return ' '.join(text.splitlines()) or 'unknown error'


def _int_or(value, fallback):
    """value as an int when it is a number, else the fallback."""
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def post_frame(helper_port, image_b64):
    """Hand one JPEG to the helper; return its JSON answer (any status).

    The helper banks a capture only when the head is in the pose it asks
    for, and its answer names the pose it wants next (enroll_pose contract).
    """
    body = json.dumps({"image_b64": image_b64, "mode": "capture"}).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{helper_port}/frame",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=HELPER_TIMEOUT_SECONDS) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        # The helper answers failures as JSON too (bad frame, HTTP 500): read
        # the body so the progress line still carries the helper's words.
        try:
            return json.loads(exc.read().decode("utf-8"))
        except Exception:
            return {"error": f"helper answered HTTP {exc.code}"}


class LatestFrameReader(threading.Thread):
    """Reads the camera as fast as it delivers and keeps only the newest frame.

    A stream camera produces frames continuously (25 or more a second).
    Reading one frame every LOOP_SECONDS would leave the older ones queued,
    so the preview and the guided capture would fall further behind the
    person with every second. One daemon thread reads and remembers the
    newest frame and its arrival time; the loop takes that one.
    """

    def __init__(self, cap):
        super().__init__(daemon=True)
        self.cap = cap
        self.lock = threading.Lock()
        self.frame = None
        self.frame_at = None
        self.frame_seq = 0         # bumped on every new picture (stream newness)
        self.frame_read_at = None  # wall-clock read time (X-Captured-At)
        self.started_at = time.monotonic()
        self.running = True

    def run(self):
        while self.running:
            ok, frame = self.cap.read()
            if not self.running:
                return
            with self.lock:
                if ok and frame is not None:
                    self.frame = frame
                    self.frame_at = time.monotonic()
                    self.frame_read_at = time.time()
                    self.frame_seq += 1

    def latest(self):
        """(the newest frame or None, its age in seconds or None)."""
        with self.lock:
            if self.frame is None or self.frame_at is None:
                return None, None
            return self.frame, time.monotonic() - self.frame_at

    def newest(self):
        """(newest frame or None, its sequence number, wall-clock read time).

        The stream sender ticks faster than the guided capture, so it takes
        the newest picture straight from the reader, a cheap way to see
        whether the picture changed since its last post (frame_seq), and
        the frame's capture time for the POST's X-Captured-At header.
        """
        with self.lock:
            return self.frame, self.frame_seq, self.frame_read_at

    def stop(self):
        """Ask the thread to end and wait (bounded) for a read in flight.

        The capture is released only after this call: releasing it under a
        read in flight can crash the interpreter. One read waits at most the
        camera's own read timeout (camera_source: 10 s for a stream address).
        """
        self.running = False
        self.join(timeout=READ_JOIN_TIMEOUT_SECONDS)


class StdinWatch(threading.Thread):
    """Ends the loop the moment the back end closes this script's stdin.

    That close is the back end's stop signal. It needs no network and no
    helper, so it works even while a request to the helper is still waiting
    (the helper ends cleanly but slowly: it unloads its model).
    """

    def __init__(self, stop_flag):
        super().__init__(daemon=True)
        self.stop_flag = stop_flag

    def run(self):
        try:
            while sys.stdin.read(4096):
                pass
        except Exception:
            pass
        self.stop_flag.set()


# Pose prompts for the overlay stream: exactly the words the enrolment card shows
# (PRISM-ai--web ClassroomEnrollment.jsx POSE_TEXT), so the person in front
# of the camera reads the same sentence the administrator sees. The list's
# length is also the counter's fallback total (the card's "|| 5").
POSE_LABELS = {
    'front': 'Look straight at the camera',
    'left': 'Turn your head to your left',
    'right': 'Turn your head to your right',
    'up': 'Look slightly up',
    'down': 'Look slightly down',
}

# Verdict words for the overlay stream, the classroom card's VERDICT_TEXT lines,
# keyed by the verdict values the helper answers with.
VERDICT_LABELS = {
    'no_face': 'No face in the picture',
    'multiple': 'More than one face: only the pupil in front of the camera',
    'low_confidence': 'Hold still, look at the camera',
    'ok': 'Good',
}

# Arrow direction rule (how the enrolment card draws its pose cue,
# EnrollmentCamera.jsx PoseCue): the camera picture is not mirrored, so the
# pupil's own left is the picture's RIGHT side. The 'left' pose therefore
# points to picture right, 'right' to picture left; 'up' and 'down' point
# along the picture's vertical axis (image y grows downward); 'front' has
# no arrow.
ARROW_ENDS = {
    'left': (1, 0),    # picture right = the pupil's own left
    'right': (-1, 0),  # picture left = the pupil's own right
    'up': (0, -1),     # picture up
    'down': (0, 1),    # picture down
}


def arrow_for(pose_key):
    """Arrow end offsets (dx, dy) for one pose key, None when there is none.

    dx is picture right, dy is picture down (image coordinates). The left/
    right rule is the ARROW_ENDS comment above: the picture is not mirrored,
    so 'left' points to picture right, exactly like the card's cue.
    """
    return ARROW_ENDS.get(pose_key)


def draw_enrol_overlay(frame, pose_label, arrow, captured, total,
                       verdict_text, bbox=None):
    """Return a copy of frame with the enrolment card's overlay drawn on.

    The same big pose sentence, arrow plate, verdict line and counter the
    enrolment card shows, drawn onto the live picture, so the person in
    front of the camera and the administrator read the same words from the
    same page. arrow is an end-offset pair from arrow_for (None draws no
    arrow; the caller applies the pose's own ARROW_ENDS rule), and bbox
    (x, y, w, h) draws the face box when the caller has one, in pixels of
    exactly this frame. Drawing lands on a copy; the caller's frame is
    never modified.
    """
    import cv2

    canvas = frame.copy()
    h, w = canvas.shape[:2]

    # Hershey cap height is about 22 px at font scale 1: this converts a
    # wanted cap height (as a fraction of the frame height) to a scale.
    def cap_scale(cap_fraction):
        return max(0.4, h * cap_fraction / 22.0)

    # Two passes per text: a dark outline under the light fill, so the
    # words read on any background.
    def put_centered(text, baseline_y, scale, thickness):
        (text_w, _text_h), _base = cv2.getTextSize(
            text, cv2.FONT_HERSHEY_SIMPLEX, scale, thickness)
        origin = (int(w / 2 - text_w / 2), int(baseline_y))
        cv2.putText(canvas, text, origin, cv2.FONT_HERSHEY_SIMPLEX, scale,
                    (0, 0, 0), thickness + 2, cv2.LINE_AA)
        cv2.putText(canvas, text, origin, cv2.FONT_HERSHEY_SIMPLEX, scale,
                    (255, 255, 255), thickness, cv2.LINE_AA)

    # The face box, when the helper found one: pixels of exactly this
    # frame (the sender passes the box scaled to the stream's width).
    if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
        try:
            x, y, bw, bh = (int(v) for v in bbox)
        except (TypeError, ValueError):
            x = None
        if x is not None:
            cv2.rectangle(canvas, (x, y), (x + bw, y + bh), BOX_COLOR, 2)

    if pose_label:
        # The pose wanted, in large letters at the top (about one
        # twelfth of the frame height).
        put_centered(pose_label, h * 0.10, cap_scale(1 / 12),
                     max(2, round(h / 12 / 22)))

    if arrow is not None:
        plate = max(48, int(h / 5))
        px = (w - plate) // 2
        py = int(h * 0.16)
        # A white plate with a dark outline: the arrow reads on any
        # background.
        cv2.rectangle(canvas, (px, py), (px + plate, py + plate),
                      (255, 255, 255), -1)
        cv2.rectangle(canvas, (px, py), (px + plate, py + plate),
                      (0, 0, 0), max(2, plate // 24))
        # Thick shaft (cv2.line) plus head (cv2.arrowedLine on the last
        # segment), pointing along the ARROW_ENDS rule.
        dx, dy = arrow
        cx, cy = px + plate // 2, py + plate // 2
        reach = int(plate * 0.32)
        head = int(plate * 0.14)
        start = (cx - dx * reach, cy - dy * reach)
        shaft_end = (cx + dx * (reach - head), cy + dy * (reach - head))
        end = (cx + dx * reach, cy + dy * reach)
        thickness = max(3, plate // 12)
        cv2.line(canvas, start, shaft_end, (0, 0, 0), thickness,
                 cv2.LINE_AA)
        cv2.arrowedLine(canvas, shaft_end, end, (0, 0, 0), thickness,
                        tipLength=0.9, line_type=cv2.LINE_AA)

    if verdict_text:
        put_centered(verdict_text, h * 0.87, cap_scale(1 / 30),
                     max(1, round(h / 30 / 22)))

    if total > 0:
        put_centered(f"{captured} of {total}", h * 0.95, cap_scale(1 / 15),
                     max(1, round(h / 15 / 22)))

    return canvas


class PreviewSender(threading.Thread):
    """Streams the newest overlay JPEG to the helper's /preview_frame route.

    One tick takes the newest camera frame straight from the reader, draws
    the overlay with the loop's latest state, encodes it at the stream's
    quality and width, and POSTs it. The POST runs here, never in the
    capture loop, so a slow helper costs this thread a tick and never
    stalls the guided capture. One slot: a POST that is still running is
    abandoned with its own picture, the next tick's newer picture takes
    its place, and only the newest JPEG is ever handed to the helper.
    Posts run between PREVIEW_SEND_MIN_PER_SECOND and
    PREVIEW_SEND_MAX_PER_SECOND a second: a camera slower than the floor
    still streams (its newest picture is repeated), a faster one never
    floods the helper. Every failure is silent: a missed stream picture
    must never end a capture.
    """

    def __init__(self, helper_port, frame_getter, state_getter):
        super().__init__(daemon=True)
        self.helper_port = helper_port
        self.frame_getter = frame_getter  # () -> (frame, seq, read_at)
        self.state_getter = state_getter  # () -> the loop's overlay state copy
        self._last_seq = None
        self._last_post = 0.0
        self.running = True

    def stop(self):
        """Ask the thread to end; it checks between ticks."""
        self.running = False

    def run(self):
        while self.running:
            time.sleep(1.0 / PREVIEW_SEND_MAX_PER_SECOND)
            if not self.running:
                return
            try:
                frame, seq, read_at = self.frame_getter()
                if frame is None:
                    continue
                # A new picture posts at once (up to the ceiling); an
                # unchanged picture is repeated only once the floor's
                # interval has passed, so the stream never delivers fewer
                # than PREVIEW_SEND_MIN_PER_SECOND posts a second.
                if (seq == self._last_seq
                        and time.monotonic() - self._last_post
                        < 1.0 / PREVIEW_SEND_MIN_PER_SECOND):
                    continue
                item = self._draw_and_encode(frame, read_at)
                if item is None:
                    continue
                self._last_seq = seq
                self._post(item)
                self._last_post = time.monotonic()
            except Exception:
                pass  # a broken stream tick must never end the capture

    def _draw_and_encode(self, frame, read_at):
        """One stream picture: (JPEG bytes, X-Captured-At value) or None."""
        import cv2

        state = self.state_getter()
        raw_width = frame.shape[1]
        stream_width = min(raw_width, STREAM_MAX_WIDTH)
        if stream_width < raw_width:
            frame = cv2.resize(
                frame,
                (stream_width,
                 max(1, round(frame.shape[0] * stream_width / raw_width))),
            )
        # The face box arrives in pixels of the width the helper evaluated
        # at; both resizes keep the ratio, so one factor maps it onto the
        # stream's width.
        bbox = state.get("bbox")
        eval_width = state.get("eval_width") or 0
        if (isinstance(bbox, (list, tuple)) and len(bbox) == 4
                and eval_width > 0 and stream_width != eval_width):
            try:
                bbox = [round(v * stream_width / eval_width) for v in bbox]
            except (TypeError, ValueError):
                bbox = None
        canvas = draw_enrol_overlay(
            frame,
            state.get("pose_label", ""),
            state.get("arrow"),
            state.get("captured", 0),
            state.get("total", 0),
            state.get("verdict_text", ""),
            bbox=bbox,
        )
        ok, buf = cv2.imencode(
            ".jpg", canvas,
            [int(cv2.IMWRITE_JPEG_QUALITY), STREAM_JPEG_QUALITY])
        if not ok:
            return None
        captured = None
        if read_at is not None:
            # The same microseconds format the recognition stream's part
            # header carries (camera_feed.stream_part_header): the helper
            # echoes it, so the page can measure the stream delay itself.
            captured = str(int(round(read_at * 1000000)))
        return buf.tobytes(), captured

    def _post(self, item):
        """One POST to /preview_frame; never raises, bounded in time."""
        jpeg, captured = item
        headers = {
            "Content-Type": "image/jpeg",
            # Same bridge-key scheme as the recognition program's /shutdown
            # route: the helper refuses a wrong or missing key.
            "X-PRISM-Key": os.environ.get("AI_BRIDGE_KEY", ""),
        }
        if captured:
            headers["X-Captured-At"] = captured
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.helper_port}/preview_frame",
            data=jpeg,
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(
                    req, timeout=PREVIEW_POST_TIMEOUT_SECONDS) as resp:
                resp.read()
        except Exception:
            pass  # the next tick simply tries the newest picture again


def run_loop(args, reader, started_at, stop_flag):
    """The capture and hand-over cycle; returns on done, raises on failure.

    One iteration every LOOP_SECONDS, on the newest frame the reader thread
    holds. Without the pause at the end the loop ran as fast as the camera
    and the model allowed, and flooded both. The live overlay stream posts
    from its own PreviewSender thread, at the camera's own pace and never
    through this loop.
    """
    import cv2

    helper_misses = 0
    # The overlay state the stream sender draws with: the loop refreshes it
    # after every helper answer, the sender reads a copy on every tick.
    # One small lock, never held across I/O on either side.
    overlay_lock = threading.Lock()
    overlay_state = {
        "pose_label": "", "arrow": None, "captured": 0, "total": 0,
        "verdict_text": "", "bbox": None, "eval_width": 0,
    }

    def note_overlay_state(answer, eval_width):
        """Fold one helper answer into the stream's overlay state.

        The pose wanted next (the helper's coaching line first, then the
        pose's own words), the arrow, the counter and the verdict: exactly
        what the enrolment card shows. eval_width is the width of the frame
        the helper evaluated, so the sender can scale the face box onto a
        differently sized stream frame.
        """
        pose_key = answer.get("next_pose") if isinstance(answer.get("next_pose"), str) else ""
        verdict = answer.get("verdict") if isinstance(answer.get("verdict"), str) else ""
        hint = answer.get("pose_hint") if isinstance(answer.get("pose_hint"), str) else ""
        with overlay_lock:
            overlay_state.update({
                "pose_label": hint or POSE_LABELS.get(pose_key, ""),
                "arrow": arrow_for(pose_key),
                "captured": _int_or(answer.get("captures"), 0),
                "total": _int_or(answer.get("required"), len(POSE_LABELS)),
                "verdict_text": VERDICT_LABELS.get(verdict, ""),
                "bbox": answer.get("bbox"),
                "eval_width": eval_width,
            })

    def overlay_copy():
        with overlay_lock:
            return dict(overlay_state)

    sender = PreviewSender(args.helper_port, reader.newest, overlay_copy)
    sender.start()
    try:
        while True:
            loop_started = time.monotonic()
            if stop_flag.is_set():
                print("CAPTURE_STOPPED", flush=True)
                return
            if loop_started - started_at >= MAX_RUN_SECONDS:
                raise CaptureError("enrolment capture timed out after 5 minutes")

            frame, age = reader.latest()
            if frame is None:
                if loop_started - reader.started_at >= FIRST_FRAME_WAIT_SECONDS:
                    raise CaptureError("the camera gave no picture", 3)
                time.sleep(0.2)
                continue
            if age > FRAME_MAX_AGE_SECONDS:
                raise CaptureError("camera stopped delivering frames", 3)

            # Shrink to PREVIEW_WIDTH keeping the ratio (skip if already
            # narrower): uploads stay small and the helper's face box comes back
            # in pixels of exactly this frame, whatever the camera's resolution.
            if frame.shape[1] > PREVIEW_WIDTH:
                scale = PREVIEW_WIDTH / frame.shape[1]
                frame = cv2.resize(frame, (PREVIEW_WIDTH, max(1, round(frame.shape[0] * scale))))

            encoded, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), JPEG_QUALITY])
            if not encoded:
                raise CaptureError("frame could not be JPEG-encoded")

            try:
                answer = post_frame(
                    args.helper_port,
                    base64.b64encode(buf.tobytes()).decode("ascii"),
                )
            except urllib.error.URLError as exc:
                # The helper is gone (the back end ended the session): nothing can
                # be banked any more. End at once, through the normal exit path, so
                # the camera is released by this script itself.
                if isinstance(exc.reason, (ConnectionRefusedError, ConnectionResetError)):
                    raise CaptureError("helper gone", 4) from exc
                helper_misses += 1
                if helper_misses >= HELPER_MAX_MISSES:
                    raise CaptureError("helper unreachable", 4)
                time.sleep(LOOP_SECONDS)
                continue
            except (OSError, ValueError):
                helper_misses += 1
                if helper_misses >= HELPER_MAX_MISSES:
                    raise CaptureError("helper unreachable", 4)
                time.sleep(LOOP_SECONDS)
                continue
            helper_misses = 0

            if not isinstance(answer, dict):
                answer = {}

            # One JSON line per loop: whatever the helper answered, plus the
            # loop clock and the fields Express flattens into /progress.
            line = dict(answer)
            line["t"] = round(time.monotonic() - started_at, 2)
            for key in ("verdict", "captures", "required", "next_pose"):
                line.setdefault(key, None)
            print(json.dumps(line), flush=True)

            # The stream sender draws with the newest state from this
            # answer; the face box is in pixels of exactly this frame's
            # width (the frame the helper just evaluated).
            note_overlay_state(answer, frame.shape[1])

            if answer.get("done") is True:
                print("CAPTURE_DONE", flush=True)
                return

            # Pacing: one frame handed to the helper every LOOP_SECONDS.
            remaining = LOOP_SECONDS - (time.monotonic() - loop_started)
            if remaining > 0:
                time.sleep(remaining)
    finally:
        # Every exit path (CAPTURE_DONE, CAPTURE_STOPPED, CAPTURE_ERROR, an
        # unexpected exception) stops the stream sender before the camera
        # release: a daemon thread, but stopped cleanly all the same.
        sender.stop()


def main():
    parser = argparse.ArgumentParser(
        description="PRISM-AI classroom-camera enrollment capture loop"
    )
    parser.add_argument("--helper-port", type=int, default=0,
                        help="port the enrollment helper listens on (127.0.0.1)")
    parser.add_argument("--preview-file", default="",
                        help="accepted but unused: an older back end still "
                             "passes it; the preview is streamed, never "
                             "written to disk")
    args = parser.parse_args()

    # The camera comes from the environment, never the command line: the
    # value may be a stream address with embedded credentials.
    raw = (os.environ.get("CAMERA_INDEX") or "").strip()
    if not raw:
        print("CAPTURE_ERROR no camera configured (CAMERA_INDEX)", flush=True)
        return 2
    if args.helper_port <= 0:
        parser.error("--helper-port is required")

    # OpenCV (and camera_source, which imports it) is imported only after the
    # CAMERA_INDEX check, so the missing-camera error never depends on it.
    import camera_source

    source = camera_source.parse_source(raw)
    try:
        cap = camera_source.open_capture(source)
    except camera_source.CameraError as e:
        # One machine-readable line first, so the back end can show the true
        # cause; the CAPTURE_ERROR contract stays as it is.
        print(f"[CAMERA_ERROR] {e}", flush=True)
        print(f"CAPTURE_ERROR {e}", flush=True)
        return 3
    if cap is None or not cap.isOpened():
        try:
            cap.release()
        except Exception:
            pass  # release of a never-opened capture is best effort only
        print(
            f"CAPTURE_ERROR camera could not be opened ({camera_source.describe_source(source)})",
            flush=True,
        )
        return 3

    started_at = time.monotonic()
    reader = LatestFrameReader(cap)
    reader.start()
    # The back end's stop signal is the end of our stdin. Without a real
    # stdin (NUL, a console) there is nothing to watch.
    stop_flag = threading.Event()
    if sys.stdin is not None and not sys.stdin.isatty():
        StdinWatch(stop_flag).start()
    try:
        run_loop(args, reader, started_at, stop_flag)
    finally:
        reader.stop()   # before the release: no read may touch a released capture
        # The camera is freed on every exit path. The release runs with a
        # limit: with this driver it can never return (see camera_source).
        if not camera_source.release_capture(cap):
            print("CAPTURE_RELEASE_TIMEOUT", flush=True)
            os._exit(0)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except CaptureError as exc:
        print(f"CAPTURE_ERROR {one_line(exc)}", flush=True)
        sys.exit(exc.code)
    except Exception as exc:  # the contract: exactly one CAPTURE_ERROR line
        print(f"CAPTURE_ERROR {one_line(exc)}", flush=True)
        sys.exit(1)
