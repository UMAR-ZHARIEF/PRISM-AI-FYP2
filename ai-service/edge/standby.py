"""Standby state machine for the PRISM-AI camera program (PRISM_STANDBY=1).

The camera program loads its models once, then waits in standby with the
camera closed: Start AI and Stop AI open and close only the camera, so Start
AI shows a picture in under 5 seconds instead of reloading the models every
time (see contract-standby.md, 2026-12-21).

This module is pure logic: the state machine, the three HTTP handler
behaviours the stream server calls, and the [TIME] helper. No camera, no
model, no sockets, so the unit tests run without hardware.
"""

import json
import threading
import time

# The clock for [TIME] lines starts when this module is imported. The camera
# program imports it at startup, before any model loads, so "seconds since
# the program started" stays honest; unit tests can pass their own start.
_PROGRAM_STARTED = time.monotonic()

# The four states of the contract's GET /status answer.
STATES = ("closed", "opening", "open", "closing")


class Standby:
    """Camera state machine shared by the standby loop and the HTTP handlers.

    Every state change goes through a mark_* method under one lock. The
    threading Events carry the requests between the HTTP handlers (the back
    end) and the standby loop (the open/close worker):

    - start_requested: set by an accepted /camera/start, consumed by the
      standby loop right before it opens the camera.
    - stop_requested: set by /camera/stop, watched by the display loop
      exactly where it watches the /shutdown flag; cleared when a new open
      begins so a leftover stop from a finished cycle cannot close the next
      one at once.
    - closed_event: set exactly while the camera is closed (cleared when an
      open begins, set again when the camera is closed). /camera/stop waits
      on it through handle_camera_stop's wait_closed, so a 200 means a REAL
      close, never a leftover one from an earlier cycle.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._state = "closed"
        self._route = None
        self._fps = None
        self._last_error = None
        self.start_requested = threading.Event()
        self.stop_requested = threading.Event()
        self.closed_event = threading.Event()
        self.closed_event.set()  # the camera starts closed

    # ── state reads ───────────────────────────────────────────────────────
    def state(self):
        with self._lock:
            return self._state

    def last_error(self):
        """The sentence of the last failed open, or None."""
        with self._lock:
            return self._last_error

    def status_json(self):
        """The contract's GET /status body: {"standby": true, "camera": "<state>"}."""
        return json.dumps({"standby": True, "camera": self.state()})

    # ── state changes ─────────────────────────────────────────────────────
    def mark_opening(self):
        """An open attempt begins: forget leftover stops, arm the close wait."""
        with self._lock:
            self._state = "opening"
        self.stop_requested.clear()
        self.closed_event.clear()

    def begin_open(self):
        """closed → opening in one locked step, for /camera/start.

        False when the camera is not closed (already open, opening, or
        closing), so two overlapping starts cannot both be accepted.
        """
        with self._lock:
            if self._state != "closed":
                return False
            self._state = "opening"
        self.stop_requested.clear()
        self.closed_event.clear()
        return True

    def mark_open(self, route, fps):
        with self._lock:
            self._state = "open"
            self._route = route
            self._fps = fps

    def mark_closing(self):
        with self._lock:
            self._state = "closing"

    def mark_closed(self):
        with self._lock:
            self._state = "closed"
        self.closed_event.set()

    def mark_error(self, sentence):
        """An open failed: the camera stays closed, the sentence is kept."""
        with self._lock:
            self._last_error = sentence
            self._state = "closed"
        self.closed_event.set()


def handle_camera_start(standby):
    """POST /camera/start: 202 when the open may begin, 409 when it may not.

    409 when the camera is already open or opening (the contract). While a
    close is in flight ("closing") the start is accepted at once (202) and
    survives the close through start_requested: the standby loop opens the
    camera right after it has closed it, so a Start clicked during a Stop
    still works. The state move to "opening" happens here under the lock, so
    a second start racing this one still sees a non-closed state (409).
    """
    with standby._lock:
        if standby._state in ("open", "opening"):
            return 409
        if standby._state == "closing":
            standby.start_requested.set()
            return 202
    if not standby.begin_open():
        # Lost a race with another accepted start: the contract's 409.
        return 409
    standby.start_requested.set()
    return 202


def handle_camera_stop(standby, wait_closed, timeout=8):
    """POST /camera/stop: 200 after the camera is closed, 409 when closed already.

    wait_closed(timeout) must return True only for a close that happened
    after this stop was asked: pass Standby.closed_event.wait (cleared when
    an open begins, set when the camera is closed again). 409 comes back at
    once when the camera is already closed, and also when the close did not
    finish within `timeout` seconds: a release that hangs ends the program
    by itself (as today), so the caller treats a missing 200 as "stuck".

    The newest intent wins: a start accepted while a close was in flight
    (202, armed through start_requested) is cleared here, so a stop asked
    after it keeps the camera closed. The stop can land in the tail of the
    close, or in the gap after mark_closed while the loop has not woken
    yet; both cases drop the pending start.
    """
    # Clear the pending start BEFORE the closed check: a stop that lands in
    # the gap (state closed again, start still armed) must cancel it too.
    standby.start_requested.clear()
    if standby.state() == "closed":
        return 409
    standby.stop_requested.set()
    if wait_closed(timeout):
        return 200
    return 409


def handle_status(standby):
    """GET /status: the contract's JSON body as a string."""
    return standby.status_json()


class Timings:
    """Prints `[TIME] <label> <seconds>` lines: the program's own timings.

    The back end reads these lines for the proof walk (models loaded, camera
    open, first picture). Seconds are counted from the program start (this
    module's import, unless a caller passes `started`) and printed with two
    decimals, with flush, so the line reaches the log at once.
    """

    def __init__(self, started=None):
        self.started = _PROGRAM_STARTED if started is None else started

    def mark(self, label):
        seconds = time.monotonic() - self.started
        print(f"[TIME] {label} {seconds:.2f}", flush=True)
