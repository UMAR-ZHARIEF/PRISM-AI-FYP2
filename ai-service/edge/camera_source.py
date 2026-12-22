"""
PRISM-AI camera source helpers
==============================
Shared by the programs that open cameras (enroll_student.py,
enroll_capture_classroom.py, face_recognition.py) so all of them open
cameras the same way.

A source is either a webcam index (int) or a stream URL / file path (str).
Index sources are measured over every route in INDEX_ROUTES and the fastest
route that really delivers pictures wins: the choice lives in
camera_feed.choose_capture, which open_capture calls (a 12 pictures a
second route can no longer beat a 30 pictures a second one; seen 2026-12-21:
the "default" route sat at 12.0 to 12.8 the whole run while MSMF held 29 to
31). URL sources use TCP (UDP gives smeared frames over Wi-Fi) and
open/read timeouts (so a dropped camera fails instead of hanging forever).

Every camera call made before a capture is accepted runs through
call_with_limit, so even a driver call that never returns (seen 2026-12-21:
one VideoCapture call kept a program on "Starting up..." for minutes) fails
the open instead of hanging the whole program.
"""

import threading
import time

import cv2

STREAM_TIMEOUT_MS = 10000  # open/read timeout for URL sources

# Routes tried, in order, for a webcam index. None means the plain
# cv2.VideoCapture(index) call with no backend argument. Every route is for
# the SAME index: the program never switches to another camera on its own.
INDEX_ROUTES = [("DirectShow", cv2.CAP_DSHOW), ("MSMF", cv2.CAP_MSMF),
                ("default", None)]

# Time limits for single camera calls (see call_with_limit): a call that
# has not returned after its limit strands itself in a daemon thread and
# counts as failed, so no camera call can hang the program.
OPEN_LIMIT_S = 8.0  # one VideoCapture open of an index route
IS_OPEN_LIMIT_S = 2.0  # one isOpened() check
READ_LIMIT_S = 2.0  # every probe read after the first picture

FIRST_FRAME_LIMIT_S = 3.0  # the first picture must arrive within this
PROBE_S = 2.0  # seconds of reading used to measure the picture rate
MIN_FPS = 5.0  # an index camera must reach this many pictures a second
MIN_FPS_STREAM = 1.0  # a stream address may legitimately be slower

# Filled by open_capture after a successful open: which route won and how
# fast it delivers pictures. Empty until then.
LAST_OPEN_INFO = {}


class CameraError(Exception):
    """A camera could not be opened, or delivers no usable pictures."""


def call_with_limit(fn, limit_s, *args):
    """Run fn(*args) in a helper daemon thread, with a time limit.

    Returns (ok, value): ok True and value = what the call returned, when
    the call finished within limit_s seconds; ok False and value None when
    the call had not returned after limit_s seconds. An exception from the
    call is raised again in the caller, so the usual error handling keeps
    working.

    A call that misses the limit is left behind in its daemon thread; the
    thread is never joined, so a camera call that never returns strands
    itself there instead of hanging the whole program. (The same idea as
    release_capture below: never wait on the driver longer than the limit.)
    """
    done = threading.Event()
    outcome = []

    def _run():
        try:
            outcome.append((True, fn(*args)))
        except BaseException as exc:
            outcome.append((False, exc))
        finally:
            done.set()

    threading.Thread(target=_run, daemon=True).start()
    if not done.wait(limit_s):
        return False, None
    ok, value = outcome[0]
    if not ok:
        raise value
    return True, value


def parse_source(raw):
    """A digit string is a webcam index; anything else (RTSP URL, file) is used as is."""
    if isinstance(raw, int):
        return raw
    raw = str(raw).strip()
    return int(raw) if raw.isdigit() else raw


def describe_source(source):
    """Camera label safe to print: hides the user and password in a URL."""
    if isinstance(source, int):
        return f"camera {source}"
    text = str(source)
    scheme, sep, rest = text.partition("://")
    if not sep or "@" not in rest:
        return text
    # Hide up to the LAST '@': a password may itself contain '@' or '/'.
    return f"{scheme}://***@{rest.rsplit('@', 1)[1]}"


def _bounded_read(cap, limit_s):
    """One cap.read() bounded by call_with_limit.

    Returns (got_picture, timed_out). A driver error counts as a frame
    that did not come back (got False), as before. A read that has not
    returned after limit_s seconds reports timed_out True and strands the
    call in its daemon thread, so the probe can fail instead of hanging.
    """
    try:
        ok, first = call_with_limit(cap.read, limit_s)
    except Exception:
        return False, False
    if not ok:
        return False, True
    return bool(first and first[0]), False


def probe(cap, first_frame_limit_s=None, probe_s=None, min_fps=None):
    """Check that an opened capture really delivers pictures.

    Times the first cap.read(): when it fails or takes longer than
    first_frame_limit_s the probe fails with "no first picture within N s".
    Then it reads for probe_s seconds, counts the frames that came back,
    and ok means fps >= min_fps. It never raises: a driver error on any
    read counts as a frame that did not come back.

    Every read runs through call_with_limit, so a read that never returns
    fails the probe with "a camera call did not return" instead of hanging
    the program: the first read gets first_frame_limit_s, the later ones
    READ_LIMIT_S.

    The limits default to the module constants at call time (not at import
    time), so tests can patch the constants on this module.
    """
    if first_frame_limit_s is None:
        first_frame_limit_s = FIRST_FRAME_LIMIT_S
    if probe_s is None:
        probe_s = PROBE_S
    if min_fps is None:
        min_fps = MIN_FPS

    start = time.monotonic()
    got, timed_out = _bounded_read(cap, first_frame_limit_s)
    if timed_out:
        return False, 0.0, "a camera call did not return"
    if not got or time.monotonic() - start > first_frame_limit_s:
        return False, 0.0, f"no first picture within {first_frame_limit_s:g} s"

    count = 0
    start = time.monotonic()
    while True:
        elapsed = time.monotonic() - start
        if elapsed >= probe_s:
            break
        got, timed_out = _bounded_read(cap, READ_LIMIT_S)
        if timed_out:
            fps = count / elapsed if elapsed > 0 else 0.0
            return False, fps, "a camera call did not return"
        if got:
            count += 1
    fps = count / elapsed if elapsed > 0 else 0.0
    if fps >= min_fps:
        return True, fps, ""
    return False, fps, f"only {fps:.1f} pictures a second (need {min_fps:g})"


def open_capture(source, timeout_ms=STREAM_TIMEOUT_MS):
    """Open `source` through camera_feed.choose_capture.

    Thin wrapper: the route choice and the newest-frame reader live in
    camera_feed, which imports this module. The import happens here inside
    the function, so loading camera_source never loads camera_feed first
    and no circular import can happen at module load.

    Webcam index: every route in INDEX_ROUTES is measured and the fastest
    route that reaches MIN_FPS is reopened and returned, so a 12 pictures
    a second route can no longer beat a 30 pictures a second one (seen
    2026-12-21: the "default" route sat at 12.0 to 12.8 while MSMF held 29
    to 31). URL / file: opened once with FFMPEG over TCP and probed with
    the slower stream threshold, as before. CameraError on failure.
    """
    import camera_feed
    return camera_feed.choose_capture(source, timeout_ms)


def release_capture(cap, timeout=2.0):
    """Release a camera without ever hanging on its driver.

    With some cameras and the DirectShow backend VideoCapture.release()
    never returns (seen 2026-12-21 on a USB camera: a program that had
    printed its last line sat in the release for minutes, and every stop of
    it left a dead process holding the camera). The release runs in a helper
    thread; when the driver has not answered after `timeout` seconds the
    caller ends its process, and the operating system closes the device.
    Returns True when the release returned.
    """
    done = threading.Event()

    def _release():
        try:
            cap.release()
        except Exception:
            pass
        finally:
            done.set()

    threading.Thread(target=_release, daemon=True).start()
    return done.wait(timeout)
