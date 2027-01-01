"""
PRISM-AI camera feed helpers
============================

The newest-frame reader and the route choice that keep the picture rate
steady and the delay under one second (user order, 2026-12-21: the rate
must hold a steady 30 and the stream delay must stay under one second).

FrameReader owns the capture in one daemon thread: it reads as fast as the
camera delivers and keeps only the newest frame, so no frame can ever wait
in a queue. The driver buffer is asked to hold one picture (best effort).
The display loop takes the newest frame through latest() and waits for the
next one through wait_new(), so a slow drawing loop drops frames instead of
falling behind the camera.

choose_capture walks the routes of a webcam index in order (see
measure_route) and keeps the first one that reaches GOOD_FPS without
releasing it; when no route is that fast, the best slower one is reopened.
The route that worked is remembered (LAST_GOOD_ROUTE) and is tried first
and alone at the next open of the same camera number, so a repeated Start
no longer re-measures every route (seen 2026-12-21: the re-measuring put
[TIME] camera open 7 to 9 s after the click, over the under-5 s target).
open_capture once kept the FIRST route above a low bar (5 pictures a
second), so a 12 pictures a second route could be chosen over a 30 pictures
a second one (seen 2026-12-21: the "default" route sat at 12.0 to 12.8 the
whole run while the MSMF route held 29 to 31). The measure-everything-then-
reopen rule that replaced it met a camera still held by a hanging release
(seen 2026-12-21, 17:15 to 17:38), so a good route is never released now.
One [ROUTE] line per measured route is printed to the standard output with
flush (see _route_log_line).

FeedMetrics turns the frames fed by the display loop into the once-a-second
[FEED] log line: clock, camera-to-picture delay, buffer delay, brightness,
route, best match.

When a walk of the routes ends with nothing kept (a camera that just woke
from a rest can open dark: seen 2026-12-21 the first walk gave a black
picture at 1.0 pictures a second and the same camera seconds later gave
30.5), _choose_index_route waits DARK_RETRY_WAIT_S and walks the routes
again, up to DARK_RETRIES more times, before it gives up.

stream_part_header builds the X-Captured-At header for one part of the live
picture stream, so the browser can measure the stream delay itself.
"""

import os
import threading
import time

import cv2

import camera_source

# Seconds of reading used to measure one route's picture rate (see
# measure_route). 0.5 s is still a real measurement (about 15 pictures at
# 30 pictures a second) and halves the wait of every measured route. A
# module constant so tests can patch it to stay fast.
MEASURE_S = 0.5

# The steady picture rate asked of the driver (set_steady_rate). Nothing
# else is forced: the resolution is never touched, by the project's rule.
STEADY_FPS = 30.0

# A webcam route this fast is good enough at once: choose_capture keeps it
# without releasing it (see _choose_index_route). Routes between
# camera_source.MIN_FPS and this are the slow ones that are remembered and
# reopened when no route is kept. A module constant so tests can patch it.
GOOD_FPS = 25.0

# The route that worked at the previous open: a route name from
# camera_source.INDEX_ROUTES, or None. Set whenever a route is kept or
# reopened (see _try_remembered_route and _walk_index_routes). At the next
# open of the same camera number that route is tried first and alone, so a
# repeated Start no longer re-measures every route (seen 2026-12-21: the
# re-measuring put [TIME] camera open 7 to 9 s after the click, over the
# under-5 s target from the click to the picture on the page). The memory
# is trusted only while camera_source.LAST_OPEN_INFO still records exactly
# that route on exactly that source: LAST_OPEN_INFO is the module's own
# record of the last open and is written by the same keep and reopen paths
# that set LAST_GOOD_ROUTE, so agreement means the memory describes the
# open that just happened in this program (see _choose_index_route).
# Cleared only when no route passes at all (see _choose_index_route). A
# module variable so tests can patch and inspect it.
LAST_GOOD_ROUTE = None

# FeedMetrics frame interval fallback when LAST_OPEN_INFO has no fps
# (about 30 pictures a second).
DEFAULT_FRAME_INTERVAL_S = 1.0 / 30.0

# A dark first open is retried inside the same start (seen 2026-12-21:
# after a rest the first walk opened a route that delivered a black
# picture at 1.0 pictures a second, and the same camera seconds later
# delivered 30.5 on the same route; the program used to give up after one
# walk and the back end had to restart it). When a walk of the routes ends
# with nothing kept, the program waits DARK_RETRY_WAIT_S seconds and walks
# the routes again, up to DARK_RETRIES more times. Module constants so
# tests can patch them.
DARK_RETRY_WAIT_S = 2.0
DARK_RETRIES = 2


def set_steady_rate(cap):
    """Ask the driver for a steady picture rate (best effort, never raises).

    Sets CAP_PROP_FPS to 30 on routes that accept it. Nothing else is
    forced: the resolution is never touched, by the project's rule. The set
    runs bounded through call_with_limit, so a driver that never answers
    cannot hang the program, and a driver that refuses is ignored.
    """
    try:
        camera_source.call_with_limit(cap.set, 1.0,
                                      cv2.CAP_PROP_FPS, STEADY_FPS)
    except Exception:
        pass


def frame_brightness(frame):
    """Mean pixel value of a downscaled copy of the frame (0 to 255).

    The copy is tiny (32 x 18), so this is cheap enough to run once per
    published frame: no numpy work on the full-size frame. Returns None
    when the frame carries no pixels.
    """
    try:
        small = cv2.resize(frame, (32, 18))
        return float(small.mean())
    except Exception:
        return None


def stream_part_header(read_at):
    """The HTTP header line for one part of the live picture stream.

    X-Captured-At carries the frame's read time in microseconds since the
    epoch, so the browser can measure the stream delay itself (arrival time
    minus this value). Returns None when no frame time is known; the part
    is then written without the header.
    """
    if read_at is None:
        return None
    return f"X-Captured-At: {int(round(read_at * 1000000))}"


class FrameReader(threading.Thread):
    """Reads the capture in one daemon thread and keeps only the newest frame.

    The camera delivers frames continuously; a loop that draws, encodes and
    publishes between reads is slower than the camera, so frames pile up in
    the driver's buffer and the picture falls behind (delay nobody measured
    before 2026-12-21). This thread reads as fast as the camera delivers and
    stores every frame over the previous one under a lock, so a frame can
    never wait in a queue. After opening, CAP_PROP_BUFFERSIZE is set to 1
    (best effort): the driver must not queue frames either.

    frames_read counts the frames the camera delivered. frames_dropped
    counts the frames a slow consumer skipped (the seq numbers it never
    saw, counted when latest() hands out a newer frame).

    latest() and wait_new() are used from the display thread only; the
    condition lock keeps them race-free against run().
    """

    def __init__(self, cap, read_limit_s=None):
        super().__init__(daemon=True)
        self.cap = cap
        self._read_limit_s = (camera_source.READ_LIMIT_S
                              if read_limit_s is None else read_limit_s)
        self._cond = threading.Condition()
        self._frame = None
        self._read_at = None
        self._seq = 0
        self._handed_seq = 0
        self._running = True
        self.frames_read = 0
        self.frames_dropped = 0
        self.last_read_failed_at = None  # time.monotonic() of the last failed read
        # The driver must not queue frames behind the reader (best effort).
        try:
            camera_source.call_with_limit(cap.set, 1.0,
                                          cv2.CAP_PROP_BUFFERSIZE, 1)
        except Exception:
            pass

    def run(self):
        while self._running:
            try:
                ok, item = camera_source.call_with_limit(
                    self.cap.read, self._read_limit_s)
            except Exception:
                # A driver error counts as a frame that did not come back
                # (same rule as camera_source.probe): pause and go on.
                ok, item = True, (False, None)
            if not ok:
                # The read never came back: it strands in call_with_limit's
                # daemon thread. Stop reading (a second read issued while
                # one is still in flight can wedge some drivers); the
                # display loop ends the program through its silence rule.
                with self._cond:
                    self.last_read_failed_at = time.monotonic()
                break
            ret, frame = item
            if ret and frame is not None:
                read_at = time.time()
                with self._cond:
                    self._frame = frame
                    self._read_at = read_at
                    self._seq += 1
                    self.frames_read += 1
                    self._cond.notify_all()
            else:
                with self._cond:
                    self.last_read_failed_at = time.monotonic()
                time.sleep(0.03)

    def latest(self):
        """(newest frame, its read time, its sequence number) or (None, None, 0).

        read_at is time.time() at the moment the read returned. Frames the
        caller skipped since the previous hand-out are added to
        frames_dropped here: only the newest frame is ever kept, so a
        skipped seq number is a frame nobody saw.
        """
        with self._cond:
            if self._frame is None:
                return None, None, 0
            seq = self._seq
            skipped = seq - self._handed_seq - 1
            if skipped > 0:
                self.frames_dropped += skipped
            self._handed_seq = seq
            return self._frame, self._read_at, seq

    def wait_new(self, seq, timeout):
        """Wait up to `timeout` seconds for a frame newer than `seq`.

        Returns True when a newer frame arrived. Lets the display loop
        sleep instead of spinning while the camera has nothing new.
        """
        with self._cond:
            return self._cond.wait_for(lambda: self._seq > seq, timeout)

    def stop(self):
        """Ask the loop to end and wait (bounded) for it.

        The join is bounded at 3 s and never blocks on a read that hangs: a
        hanging read strands itself in call_with_limit's daemon thread and
        the loop ends when the read bound fires. The caller releases the
        capture only after this returns (releasing under a read in flight
        can crash the interpreter).
        """
        self._running = False
        self.join(timeout=3.0)


def _route_log_line(route_name, measured, remembered=False):
    """The one [ROUTE] line for a measured route (see measure_route).

    Shapes: "[ROUTE] DirectShow: opened, first picture 0.21 s, 29.8
    pictures a second, brightness 118", "[ROUTE] MSMF: not opened", and
    "[ROUTE] default: opened, first picture 3.02 s (too slow), 0.0 pictures
    a second, brightness 0" when the first picture needed longer than
    FIRST_FRAME_LIMIT_S. A route that opened but delivered no first picture
    logs "no first picture". remembered=True (the remembered route tried
    first, see LAST_GOOD_ROUTE) puts "remembered, " in front of the shape:
    "[ROUTE] MSMF: remembered, opened, first picture 0.21 s, 30.2 pictures
    a second, brightness 91". No camera brand and no address ever appear:
    the line names the route only (route names come from
    camera_source.INDEX_ROUTES, describe_source is never needed here).
    """
    prefix = "remembered, " if remembered else ""
    if not measured.get("opened"):
        return f"[ROUTE] {route_name}: {prefix}not opened"
    first = measured.get("first_frame_s")
    if first is None:
        first_text = "no first picture"
    else:
        first_text = f"first picture {first:g} s"
        if first > camera_source.FIRST_FRAME_LIMIT_S:
            first_text += " (too slow)"
    fps = measured.get("fps") or 0.0
    brightness = measured.get("brightness")
    bright = int(round(brightness)) if brightness is not None else 0
    return (f"[ROUTE] {route_name}: {prefix}opened, {first_text}, "
            f"{fps:.1f} pictures a second, brightness {bright}")


def measure_route(source, route_name, backend, seconds=None,
                  remembered=False):
    """Open one route for `source` and measure how it delivers pictures.

    remembered=True marks the line of the remembered route tried first
    (see LAST_GOOD_ROUTE and _try_remembered_route): the [ROUTE] line
    carries "remembered, " in front of the usual shape. The measuring
    itself is the same in both cases.

    The open is bounded through call_with_limit with OPEN_LIMIT_S, the
    first picture must arrive within FIRST_FRAME_LIMIT_S, and the rate is
    counted over `seconds` of bounded reads (READ_LIMIT_S each, default
    MEASURE_S). Returns { route, opened, fps, brightness, first_frame_s,
    cap } where brightness is the mean pixel value of the last frame
    (0 to 255), first_frame_s the seconds the first picture took, and cap
    the still-open capture (None when the route never opened). The CALLER
    owns the capture and releases every cap it does not keep: whether a
    route is kept or released depends on the fps of the whole walk (see
    _choose_index_route), and on this camera a release can hang in the
    driver for minutes, so the decision must not be made here. It never
    raises: a route that does not open, times out or errors is reported as
    opened False (or fps 0.0). Exactly one [ROUTE] line goes to the
    standard output with flush for every measured route, on every path
    (see _route_log_line).
    """
    if seconds is None:
        seconds = MEASURE_S
    result = {"route": route_name, "opened": False, "fps": 0.0,
              "brightness": None, "first_frame_s": None, "cap": None}
    open_args = (source,) if backend is None else (source, backend)
    try:
        ok, cap = camera_source.call_with_limit(
            cv2.VideoCapture, camera_source.OPEN_LIMIT_S, *open_args)
    except Exception:
        print(_route_log_line(route_name, result, remembered), flush=True)
        return result
    if not ok:
        # The open never came back: there is no capture to release yet.
        print(_route_log_line(route_name, result, remembered), flush=True)
        return result
    result["cap"] = cap
    try:
        opened_ok, is_open = camera_source.call_with_limit(
            cap.isOpened, camera_source.IS_OPEN_LIMIT_S)
    except Exception:
        print(_route_log_line(route_name, result, remembered), flush=True)
        return result
    if not opened_ok or not is_open:
        print(_route_log_line(route_name, result, remembered), flush=True)
        return result
    result["opened"] = True

    # First picture, timed (same shape as camera_source.probe).
    start = time.monotonic()
    try:
        got, item = camera_source.call_with_limit(
            cap.read, camera_source.FIRST_FRAME_LIMIT_S)
    except Exception:
        print(_route_log_line(route_name, result, remembered), flush=True)
        return result
    if not got:
        print(_route_log_line(route_name, result, remembered), flush=True)
        return result
    ret, frame = item
    if not ret:
        print(_route_log_line(route_name, result, remembered), flush=True)
        return result
    result["first_frame_s"] = round(time.monotonic() - start, 3)
    last_frame = frame if frame is not None else None

    # Rate window: count the frames that arrive after the first one.
    count = 0
    rate_start = time.monotonic()
    while True:
        if time.monotonic() - rate_start >= seconds:
            break
        try:
            got, item = camera_source.call_with_limit(
                cap.read, camera_source.READ_LIMIT_S)
        except Exception:
            break
        if not got:
            break
        ret, frame = item
        if not ret:
            break
        count += 1
        if frame is not None:
            last_frame = frame
    elapsed = time.monotonic() - rate_start
    if elapsed > 0:
        result["fps"] = round(count / elapsed, 1)
    if last_frame is not None:
        result["brightness"] = frame_brightness(last_frame)
    print(_route_log_line(route_name, result, remembered), flush=True)
    return result


def _try_remembered_route(source):
    """Measure the remembered route alone and keep it when still good.

    Called by _choose_index_route only when LAST_GOOD_ROUTE is trusted
    (the route that worked at the previous open of the same camera number,
    see the LAST_GOOD_ROUTE comment and the trust check there). The route
    is opened and measured the ordinary way (measure_route: bounded open,
    first picture within FIRST_FRAME_LIMIT_S, rate over MEASURE_S, one
    [ROUTE] line carrying "remembered"). When it reaches GOOD_FPS it is
    kept at once and no other route is measured: LAST_OPEN_INFO is filled,
    LAST_GOOD_ROUTE stays set and the kept line says "(remembered)". When
    it is not good (not opened, no first picture in time, or below
    GOOD_FPS) the capture is released with the 1 s limit and (None,
    opened) comes back: the caller walks the remaining routes. The opened
    flag works like _walk_index_routes' opened_any, so the final
    CameraError sentence still knows whether any route opened at all.
    """
    global LAST_GOOD_ROUTE
    backends = dict(camera_source.INDEX_ROUTES)
    route_name = LAST_GOOD_ROUTE
    measured = measure_route(source, route_name, backends[route_name],
                             remembered=True)
    cap = measured.get("cap")
    if (measured["opened"] and cap is not None
            and measured["fps"] >= GOOD_FPS):
        camera_source.LAST_OPEN_INFO.clear()
        camera_source.LAST_OPEN_INFO.update({
            "source": camera_source.describe_source(source),
            "route": route_name,
            "fps": round(measured["fps"], 1),
            "brightness": (round(measured["brightness"], 1)
                           if measured["brightness"] is not None else None),
        })
        LAST_GOOD_ROUTE = route_name
        print(f"[ROUTE] kept {route_name} (remembered)", flush=True)
        return cap, True
    if cap is not None:
        camera_source.release_capture(cap, timeout=1.0)
    return None, bool(measured["opened"])


def choose_capture(source, timeout_ms=None):
    """Open the best route for `source` and return the capture.

    Webcam number (int): when LAST_GOOD_ROUTE is trusted (the route that
    worked at the previous open of the same camera number, see
    _try_remembered_route) that route is opened and measured first and
    alone; only when it does not reach GOOD_FPS does the walk run over the
    remaining routes. Otherwise the routes in camera_source.INDEX_ROUTES
    are walked in order (measure_route) and the first route that reaches
    GOOD_FPS is KEPT at once (no release, no reopen: on this camera a
    release can hang in the driver for minutes and the next open then
    meets a device that is still held, seen 2026-12-21 17:15 to 17:38).
    Slower passing routes (MIN_FPS <= fps < GOOD_FPS) are released with a
    1 s limit, and when no route reached GOOD_FPS the best of them is
    reopened (highest fps first, ties: the earliest in the list, the
    next-best one is tried when a reopen fails). When no route passes, the
    walk is repeated after a short wait (see _choose_index_route); when
    the last walk still fails, CameraError carries the same two sentences
    open_capture always used (never opened at all, versus opened but no
    picture). LAST_OPEN_INFO is filled with source, route, fps and
    brightness.

    Stream address or file (str): exactly the open open_capture did, one
    FFMPEG open over TCP with open/read timeouts, probed with the slower
    stream threshold; LAST_OPEN_INFO route is "FFMPEG". CameraError on
    failure.
    """
    if isinstance(source, int):
        return _choose_index_route(source)
    if timeout_ms is None:
        timeout_ms = camera_source.STREAM_TIMEOUT_MS
    return _open_stream(source, timeout_ms)


def _walk_index_routes(source, skip_route=None):
    """One walk of the index routes in order, keeping the first good capture.

    Returns (cap, opened_any): cap the kept or reopened capture (None when
    nothing passed in this walk), opened_any whether any route opened at
    all in this walk (the caller keeps it across the rounds for the final
    CameraError sentence). The caller owns the rounds: when this walk
    keeps nothing, _choose_index_route waits and walks again (see
    DARK_RETRY_WAIT_S).

    skip_route (a route name, or None) is not measured in this walk: the
    caller passes the remembered route only for the FIRST walk after its
    failure at _try_remembered_route, so it is not measured twice in a
    row; later walks measure every route again (see _choose_index_route).

    Measuring opens and releases each route, and on this camera (seen
    2026-12-21, 17:15 to 17:38) a release can hang in the driver for
    minutes, so a later open of the same camera meets a device that is
    still held. The walk therefore measures one route at a time and KEEPS
    the first route that reaches GOOD_FPS: that capture is handed back at
    once, untouched. A slower passing route (MIN_FPS <= fps < GOOD_FPS) is
    remembered as the best so far with its numbers and released with a 1 s
    limit before the next route is tried. A route below camera_source
    .MIN_FPS (never opened, no picture, or too slow) always loses and is
    released with the 1 s limit. After the list: a kept route wins;
    otherwise the best passing route is reopened the way the old
    measure-everything-then-reopen rule did (highest fps first, ties keep
    the earlier route, the next-best one is tried when a reopen fails).
    """
    global LAST_GOOD_ROUTE
    passing = []
    opened_any = False
    for route_name, backend in camera_source.INDEX_ROUTES:
        if route_name == skip_route:
            # The remembered route was just measured and failed (see
            # _choose_index_route): it is not measured again this open.
            continue
        measured = measure_route(source, route_name, backend)
        cap = measured.get("cap")
        if measured["opened"]:
            opened_any = True
        if not measured["opened"] or measured["fps"] < camera_source.MIN_FPS:
            # Below the usable bar (or never opened): the route loses. Let
            # the device go before the next route opens; the 1 s limit
            # keeps a release that hangs from stalling the whole walk.
            if cap is not None:
                camera_source.release_capture(cap, timeout=1.0)
            continue
        if cap is not None and measured["fps"] >= GOOD_FPS:
            # Good enough at once: this capture is the winner. Releasing it
            # and reopening it (the old way) is exactly what met a camera
            # that was still held, so it is handed back as it is.
            camera_source.LAST_OPEN_INFO.clear()
            camera_source.LAST_OPEN_INFO.update({
                "source": camera_source.describe_source(source),
                "route": route_name,
                "fps": round(measured["fps"], 1),
                "brightness": (round(measured["brightness"], 1)
                               if measured["brightness"] is not None else None),
            })
            LAST_GOOD_ROUTE = route_name
            print(f"[ROUTE] kept {route_name}", flush=True)
            return cap, True
        if cap is not None:
            camera_source.release_capture(cap, timeout=1.0)
        passing.append((measured["fps"], route_name, backend, measured))
    # Highest fps first. sorted is stable, so equal fps keep the
    # INDEX_ROUTES order: the earliest route in the list wins a tie.
    passing.sort(key=lambda entry: -entry[0])
    for fps, route_name, backend, measured in passing:
        open_args = (source,) if backend is None else (source, backend)
        try:
            ok, cap = camera_source.call_with_limit(
                cv2.VideoCapture, camera_source.OPEN_LIMIT_S, *open_args)
        except Exception:
            continue
        if not ok:
            continue
        try:
            opened_ok, is_open = camera_source.call_with_limit(
                cap.isOpened, camera_source.IS_OPEN_LIMIT_S)
        except Exception:
            camera_source.release_capture(cap, timeout=1.0)
            continue
        if not opened_ok or not is_open:
            camera_source.release_capture(cap, timeout=1.0)
            continue
        camera_source.LAST_OPEN_INFO.clear()
        camera_source.LAST_OPEN_INFO.update({
            "source": camera_source.describe_source(source),
            "route": route_name,
            "fps": round(fps, 1),
            "brightness": (round(measured["brightness"], 1)
                           if measured["brightness"] is not None else None),
        })
        LAST_GOOD_ROUTE = route_name
        print(f"[ROUTE] reopened {route_name} (best of the slow ones)", flush=True)
        return cap, True
    return None, opened_any


def _choose_index_route(source):
    """Walk the index routes, and walk them again when the camera is dark.

    When LAST_GOOD_ROUTE is trusted (the route that worked at this
    program's previous open of the same camera number, see
    _try_remembered_route), that route is tried first and alone; when it
    is kept, the rounds end at once. When it is not good, it is released
    and the FIRST walk runs over the remaining routes (it was just
    measured and failed, so measuring it again at once would only repeat
    the wait); the later rounds walk every route again, the remembered
    route included, so a camera that wakes up seconds later can recover
    on the same route inside one open. The memory is trusted only while
    camera_source.LAST_OPEN_INFO still records exactly that route on
    exactly that source (see the LAST_GOOD_ROUTE comment); otherwise
    nothing is remembered here and the walks cover every route.

    One walk is _walk_index_routes. When it ends with nothing kept (a
    camera that just woke from a rest can open dark: seen 2026-12-21 the
    first walk gave a black picture at 1.0 pictures a second and the same
    camera seconds later gave 30.5 on the same route), the program waits
    DARK_RETRY_WAIT_S seconds and walks again, up to DARK_RETRIES more
    times (DARK_RETRIES + 1 walks in all). Every new walk is announced
    with one line, "[ROUTE] dark camera, waiting 2 s and trying again
    (round 2 of 3)", before the wait; each walk prints its [ROUTE] lines
    as before. A walk that keeps a route ends the rounds at once. When the
    last walk still fails, the same two CameraError sentences as before
    are raised: "could not be opened" when no route opened in any walk of
    this start, "gives no picture" when one did. LAST_GOOD_ROUTE is
    cleared then: no route passed at all, so the next open walks every
    route again.
    """
    global LAST_GOOD_ROUTE
    rounds = DARK_RETRIES + 1
    opened_any = False
    skip_route = None
    remembered = LAST_GOOD_ROUTE
    if remembered is not None:
        info = camera_source.LAST_OPEN_INFO
        trusted = (info.get("route") == remembered
                   and info.get("source") == camera_source.describe_source(source)
                   and remembered in dict(camera_source.INDEX_ROUTES))
        if trusted:
            cap, remembered_opened = _try_remembered_route(source)
            opened_any = opened_any or remembered_opened
            if cap is not None:
                return cap
            # The remembered route is not good this time: it was just
            # measured and released, so the first walk runs over the
            # remaining routes and the later rounds try every route again
            # (a camera waking up seconds later can recover on it).
            skip_route = remembered
    for round_index in range(1, rounds + 1):
        if round_index > 1:
            print(f"[ROUTE] dark camera, waiting {DARK_RETRY_WAIT_S:g} s and "
                  f"trying again (round {round_index} of {rounds})",
                  flush=True)
            time.sleep(DARK_RETRY_WAIT_S)
        # The skip applies to the first round only: rounds 2 and 3 walk
        # every route again, remembered route included.
        cap, walk_opened_any = _walk_index_routes(
            source,
            skip_route=skip_route if round_index == 1 else None)
        opened_any = opened_any or walk_opened_any
        if cap is not None:
            return cap
    if not opened_any:
        LAST_GOOD_ROUTE = None
        raise camera_source.CameraError(
            f"camera {source} could not be opened. "
            "Check that it is plugged in, then try again.")
    LAST_GOOD_ROUTE = None
    raise camera_source.CameraError(
        f"camera {source} is connected but gives no picture "
        "(every camera route was tried). Check the lens cap, the light "
        "and the cable, then unplug it and plug it in again.")


def no_picture_sentence(source_text, limit_s):
    """One sentence for 'opened but no picture', true for the source kind."""
    if str(source_text).rstrip('/').endswith('/device-stream'):
        # The internal relay of the device that opened the camera page: no
        # user name, password or power switch exists here; the page that
        # shares the camera stopped sending frames.
        return (f"the device camera feed {source_text} gave no picture within "
                f"{limit_s:g} s. The page that shares this device's camera "
                "closed or stopped sending; open the Camera page and press "
                "Start AI again.")
    return (f"the camera stream {source_text} gave no picture within "
            f"{limit_s:g} s. Check the address, its user name and "
            "password, and that the camera has power.")


def _open_stream(source, timeout_ms):
    """Open a stream address or file the way open_capture always did.

    TCP avoids the smeared frames UDP gives over Wi-Fi. setdefault keeps
    any options the user set on purpose. The FFMPEG open has its own
    timeout (timeout_ms); the call_with_limit bound sits a little above
    it, so the driver timeout normally fires first and the bound only
    catches an open that ignores every timeout.
    """
    os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp")
    first_frame_limit_s = timeout_ms / 1000 + 2
    open_ok, cap = camera_source.call_with_limit(
        cv2.VideoCapture, first_frame_limit_s, source, cv2.CAP_FFMPEG, [
            cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, timeout_ms,
            cv2.CAP_PROP_READ_TIMEOUT_MSEC, timeout_ms,
        ])
    if not open_ok:
        # No capture to probe or release: the stranded call is left in its
        # daemon thread. Same sentence a failed probe produces.
        raise camera_source.CameraError(
            no_picture_sentence(camera_source.describe_source(source),
                                first_frame_limit_s))
    ok, fps, _reason = camera_source.probe(
        cap, first_frame_limit_s=first_frame_limit_s,
        min_fps=camera_source.MIN_FPS_STREAM)
    if ok:
        camera_source.LAST_OPEN_INFO.clear()
        camera_source.LAST_OPEN_INFO.update({
            "source": camera_source.describe_source(source),
            "route": "FFMPEG",
            "fps": round(fps, 1),
        })
        return cap
    camera_source.release_capture(cap, timeout=1.0)
    raise camera_source.CameraError(
        no_picture_sentence(camera_source.describe_source(source),
                            first_frame_limit_s))


class FeedMetrics:
    """Turns the frames fed by the display loop into the [FEED] log line.

    The display loop feeds one sample per published frame, feed(read_at,
    published_at, brightness, best), and calls line() next to its FPS print.
    line() returns the log line at most once a second (min_interval_s) and
    None otherwise, for the frames fed since the previous line:

    [FEED] 23:58:05 | fps 30.2 | camera to picture: avg 21 ms, max 40 ms |
    picture in buffer: avg 33 ms, max 34 ms | brightness 118 | route MSMF |
    best match 0.61 Test Student

    best is the frame's best-scoring recognized entry as a dict
    { name, score } (or None when nothing was recognized); the line names
    the best score and its name of the second, or "best match none".

    "camera to picture" is published_at minus read_at: the draw, resize,
    encode and publish time. "picture in buffer" is the time between two
    published frames' read times when the reader dropped frames in between
    (the average of the read_at gaps above the camera's frame interval):
    while every gap only matches the frame interval, the camera is keeping
    up. The frame interval comes from LAST_OPEN_INFO's measured fps (the
    camera's rate at open time), with a 1/30 s fallback. Everything here is
    cheap: no numpy on large arrays, brightness arrives already measured
    from a downscaled copy. Used from the display thread only, so no lock.
    """

    def __init__(self, min_interval_s=1.0, frame_interval_s=None):
        self._min_interval_s = min_interval_s
        self._frame_interval_s = frame_interval_s
        self._window = []
        self._last_emit = None

    def feed(self, read_at, published_at, brightness, best=None):
        """One sample per published frame (display thread only).

        best is None or the frame's best recognized entry as a dict
        { name, score }, score 0 to 1.
        """
        self._window.append((read_at, published_at, brightness, best))

    def _interval_ms(self):
        """The camera's frame interval in milliseconds."""
        if self._frame_interval_s is not None:
            return self._frame_interval_s * 1000.0
        fps = camera_source.LAST_OPEN_INFO.get("fps") or 0.0
        if fps > 0:
            return 1000.0 / fps
        return DEFAULT_FRAME_INTERVAL_S * 1000.0

    def line(self, route=None):
        """The [FEED] log line at most once a second, or None.

        Emits when at least min_interval_s has passed since the previous
        line and at least one frame was fed since then; the window resets
        on each line. Called from the display thread only.
        """
        now = time.time()
        if not self._window:
            return None
        if (self._last_emit is not None
                and now - self._last_emit < self._min_interval_s):
            return None
        frames = self._window
        self._window = []
        self._last_emit = now
        span = frames[-1][0] - frames[0][0]
        if len(frames) >= 2 and span > 0:
            fps = (len(frames) - 1) / span
        else:
            fps = float(len(frames))
        delays = [(published - read) * 1000.0 for read, published, _, _ in frames]
        avg_delay = int(round(sum(delays) / len(delays)))
        max_delay = int(round(max(delays)))
        interval_ms = self._interval_ms()
        gaps = [(frames[i + 1][0] - frames[i][0]) * 1000.0
                for i in range(len(frames) - 1)]
        buffered = [gap for gap in gaps if gap > interval_ms]
        if buffered:
            avg_buffered = int(round(sum(buffered) / len(buffered)))
            max_buffered = int(round(max(buffered)))
        else:
            avg_buffered = 0
            max_buffered = 0
        brights = [b for _, _, b, _ in frames if b is not None]
        bright = int(round(sum(brights) / len(brights))) if brights else 0
        if route is None:
            route = camera_source.LAST_OPEN_INFO.get("route", "unknown")
        bests = [b for _, _, _, b in frames if b is not None]
        if bests:
            top = max(bests, key=lambda b: b["score"])
            tail = f"best match {top['score']:.2f} {top['name']}"
        else:
            tail = "best match none"
        clock = time.strftime("%H:%M:%S", time.localtime(now))
        return (f"[FEED] {clock} | fps {fps:.1f} | "
                f"camera to picture: avg {avg_delay} ms, max {max_delay} ms | "
                f"picture in buffer: avg {avg_buffered} ms, max {max_buffered} ms | "
                f"brightness {bright} | route {route} | {tail}")
