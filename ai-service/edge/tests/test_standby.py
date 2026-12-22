"""Tests for standby.py: the standby state machine and the three handler
behaviours. No camera, no model, no server socket: the fake wait_closed and
a fake standby loop play the parts the real camera program plays."""

import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from standby import (  # noqa: E402
    Standby, Timings, handle_camera_start, handle_camera_stop, handle_status,
)


class StandbyStateTests(unittest.TestCase):
    """Every path of the contract through the state machine."""

    def test_starts_closed(self):
        sb = Standby()
        self.assertEqual(sb.state(), "closed")
        self.assertTrue(sb.closed_event.is_set())

    def test_start_on_closed_marks_opening_and_wakes_the_loop(self):
        sb = Standby()
        self.assertEqual(handle_camera_start(sb), 202)
        self.assertEqual(sb.state(), "opening")
        self.assertTrue(sb.start_requested.is_set())
        # A fresh open attempt: the close wait is armed, no leftover stop.
        self.assertFalse(sb.closed_event.is_set())
        self.assertFalse(sb.stop_requested.is_set())

    def test_double_start_gives_409(self):
        sb = Standby()
        self.assertEqual(handle_camera_start(sb), 202)
        self.assertEqual(handle_camera_start(sb), 409)
        self.assertEqual(sb.state(), "opening")

    def test_start_while_open_gives_409(self):
        sb = Standby()
        sb.mark_opening()
        sb.mark_open("test-route", 30.0)
        self.assertEqual(handle_camera_start(sb), 409)
        self.assertEqual(sb.state(), "open")

    def test_start_while_closing_is_accepted_and_survives_the_close(self):
        sb = Standby()
        sb.mark_closing()  # the standby loop is mid-close
        self.assertEqual(handle_camera_start(sb), 202)
        self.assertTrue(sb.start_requested.is_set())
        sb.mark_closed()  # the close finishes
        self.assertEqual(sb.state(), "closed")
        # The pending start survives the close: the loop opens next.
        self.assertTrue(sb.start_requested.is_set())

    def test_stop_on_open_closes(self):
        sb = Standby()
        sb.mark_opening()
        sb.mark_open("test-route", 30.0)

        def fake_loop():
            self.assertTrue(sb.stop_requested.wait(1.0))
            sb.mark_closing()
            sb.mark_closed()

        worker = threading.Thread(target=fake_loop)
        worker.start()
        self.assertEqual(handle_camera_stop(sb, sb.closed_event.wait, timeout=2.0), 200)
        worker.join()
        self.assertEqual(sb.state(), "closed")
        self.assertTrue(sb.closed_event.is_set())

    def test_stop_on_closed_gives_409_at_once(self):
        sb = Standby()
        calls = []

        def wait_closed(timeout):
            calls.append(timeout)
            return True

        started = time.monotonic()
        self.assertEqual(handle_camera_stop(sb, wait_closed, timeout=8), 409)
        self.assertEqual(calls, [], "a stop on closed must not wait")
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertFalse(sb.stop_requested.is_set())

    def test_stop_waits_for_the_close_and_returns_200(self):
        sb = Standby()
        sb.mark_opening()
        sb.mark_open("test-route", 30.0)
        calls = []

        def wait_closed(timeout):
            calls.append(timeout)
            return True

        self.assertEqual(handle_camera_stop(sb, wait_closed, timeout=8), 200)
        self.assertEqual(calls, [8])
        self.assertTrue(sb.stop_requested.is_set())

    def test_stop_timeout_gives_409(self):
        sb = Standby()
        sb.mark_opening()
        sb.mark_open("test-route", 30.0)
        self.assertEqual(handle_camera_stop(sb, lambda timeout: False, timeout=8), 409)

    def test_error_returns_to_closed(self):
        sb = Standby()
        sb.mark_opening()
        sb.mark_error("no first picture within 3 s")
        self.assertEqual(sb.state(), "closed")
        self.assertEqual(sb.last_error(), "no first picture within 3 s")
        # A stop that was waiting during the failed open gets its answer.
        self.assertTrue(sb.closed_event.is_set())

    def test_full_open_close_cycle(self):
        sb = Standby()
        self.assertEqual(handle_camera_start(sb), 202)
        sb.start_requested.clear()
        sb.mark_open("test-route", 29.5)
        self.assertEqual(sb.state(), "open")
        sb.mark_closing()
        self.assertEqual(sb.state(), "closing")
        sb.mark_closed()
        self.assertEqual(sb.state(), "closed")
        self.assertTrue(sb.closed_event.is_set())
        # A new start opens again: closed_event re-arms, no leftover stop.
        self.assertEqual(handle_camera_start(sb), 202)
        self.assertFalse(sb.closed_event.is_set())
        self.assertFalse(sb.stop_requested.is_set())

    def test_mark_opening_clears_a_leftover_stop(self):
        sb = Standby()
        sb.mark_opening()
        sb.mark_open("test-route", 30.0)
        sb.stop_requested.set()  # a stop from the finished cycle
        sb.mark_opening()        # a new open begins
        self.assertFalse(sb.stop_requested.is_set())
        self.assertFalse(sb.closed_event.is_set())

    def test_stop_after_a_start_accepted_during_a_close_cancels_the_open(self):
        # Finding 1 (review W9b): Start accepted while the camera is closing
        # (202), then Stop asked before the close lands: the newest intent
        # wins, so the pending start is dropped and the camera stays closed
        # after the close instead of opening again.
        sb = Standby()
        sb.mark_closing()  # the standby loop is mid-close
        self.assertEqual(handle_camera_start(sb), 202)
        self.assertTrue(sb.start_requested.is_set())

        def fake_loop():
            # The close in flight lands while the stop waits on it.
            self.assertTrue(sb.stop_requested.wait(1.0))
            sb.mark_closed()

        worker = threading.Thread(target=fake_loop)
        worker.start()
        self.assertEqual(handle_camera_stop(sb, sb.closed_event.wait, timeout=2.0), 200)
        worker.join()
        self.assertEqual(sb.state(), "closed")
        self.assertFalse(sb.start_requested.is_set(),
                         "a stop must cancel a start accepted during a close")
        self.assertTrue(sb.stop_requested.is_set())

    def test_stop_answers_200_and_409_unchanged_with_a_pending_start(self):
        # The stop answers are unchanged: in the gap after the close (state
        # closed again, the start accepted during the close not consumed by
        # the loop yet) a stop still answers 409 at once, and it drops the
        # pending start so the camera stays closed. A stop on an open camera
        # still answers 200 once the close is reported.
        sb = Standby()
        sb.mark_closing()
        self.assertEqual(handle_camera_start(sb), 202)
        sb.mark_closed()  # the close lands first: the stop lands in the gap
        self.assertEqual(sb.state(), "closed")
        self.assertEqual(handle_camera_stop(sb, sb.closed_event.wait, timeout=8), 409)
        self.assertFalse(sb.start_requested.is_set(),
                         "the pending start must not open the camera")
        sb2 = Standby()
        sb2.mark_opening()
        sb2.mark_open("test-route", 30.0)
        self.assertEqual(handle_camera_stop(sb2, lambda timeout: True, timeout=8), 200)
        self.assertTrue(sb2.stop_requested.is_set())


class StatusJsonTests(unittest.TestCase):
    """The contract's GET /status body for each state."""

    def test_shape_for_each_state(self):
        sb = Standby()
        self.assertEqual(json.loads(sb.status_json()),
                         {"standby": True, "camera": "closed"})
        sb.mark_opening()
        self.assertEqual(json.loads(sb.status_json()),
                         {"standby": True, "camera": "opening"})
        sb.mark_open("test-route", 30.0)
        self.assertEqual(json.loads(sb.status_json()),
                         {"standby": True, "camera": "open"})
        sb.mark_closing()
        self.assertEqual(json.loads(sb.status_json()),
                         {"standby": True, "camera": "closing"})
        sb.mark_closed()
        self.assertEqual(json.loads(sb.status_json()),
                         {"standby": True, "camera": "closed"})

    def test_handle_status_returns_the_json(self):
        sb = Standby()
        self.assertEqual(handle_status(sb), sb.status_json())
        self.assertEqual(json.loads(handle_status(sb)),
                         {"standby": True, "camera": "closed"})


class TimingsTests(unittest.TestCase):
    """The [TIME] lines: two decimals, seconds since the program started."""

    def _mark_line(self, timings, label):
        buf = io.StringIO()
        with redirect_stdout(buf):
            timings.mark(label)
        return buf.getvalue()

    def test_two_decimals_since_a_given_start(self):
        t = Timings(started=time.monotonic() - 1.25)
        line = self._mark_line(t, "models loaded")
        self.assertTrue(line.startswith("[TIME] models loaded "), line)
        match = re.search(r"(\d+\.\d{2})\s*$", line)
        self.assertIsNotNone(match, line)
        seconds = float(match.group(1))
        self.assertGreaterEqual(seconds, 1.2, line)
        self.assertLessEqual(seconds, 2.0, line)

    def test_default_clock_starts_at_import(self):
        t = Timings()
        line = self._mark_line(t, "camera open")
        self.assertTrue(line.startswith("[TIME] camera open "), line)
        seconds = float(line.strip().rsplit(" ", 1)[1])
        self.assertGreaterEqual(seconds, 0.0, line)
        self.assertLess(seconds, 60.0, line)


class StandbyReloadTests(unittest.TestCase):
    """The standby flow reloads the face prints at every camera open.

    The program lives for hours in standby, so an enrolment made in another
    window must be recognized without ending the program. Proven end to end
    with everything mocked (no camera, no model, no socket, no DB read): a
    subprocess with PRISM_STANDBY=1 runs run_standby through two starts with
    load_enrolled_students patched, and the patch must be called exactly
    once per open (two opens, two calls), the same refresh today's 'r' hot
    reload does (db_holder[0] = load_enrolled_students()).
    """

    DRIVER_TEMPLATE = textwrap.dedent('''
        import argparse, io, sys, threading, time
        from contextlib import redirect_stdout
        sys.path.insert(0, r"__EDGE_DIR__")
        import face_recognition as fr
        from standby import handle_camera_start

        calls = []

        def fake_reload():
            calls.append(1)
            return (["S1", "S2"], ["e1", "e2", "e3"], [None, None, None])

        fr.load_enrolled_students = fake_reload

        class FakeCap:
            def isOpened(self):
                return True

        class FakeReader:
            def __init__(self, cap):
                self.last_read_failed_at = None
            def latest(self):
                return None, 0, 0
            def wait_new(self, seq, timeout):
                time.sleep(0.02)
            def start(self):
                pass
            def stop(self):
                pass

        def fake_worker(app_holder, emotion_engine, db_holder, threshold,
                        stop_event, tiled=False):
            while not stop_event.is_set():
                time.sleep(0.02)

        fr.CAMERA_SILENCE_LIMIT = 0.5
        fr.LAST_OPEN_INFO = {"route": "test-route", "fps": 30.0}
        fr.open_capture = lambda source: FakeCap()
        fr.release_capture = lambda cap, timeout=2.0: True
        fr.set_steady_rate = lambda cap: None
        fr.FrameReader = FakeReader
        fr.ai_worker_loop = fake_worker
        fr.start_stream_server = lambda port=5174: None

        args = argparse.Namespace(camera="0", threshold=0.4, debug=False,
                                  det_size=320, stream_port=5174,
                                  emotion_model="unused", classroom="C",
                                  tiled=False)
        buf = io.StringIO()
        thread = threading.Thread(
            target=fr.run_standby,
            args=(args, [object()], None, [([], [], [])]),
            daemon=True,
        )
        with redirect_stdout(buf):
            thread.start()
            deadline = time.monotonic() + 10
            while fr._standby is None and time.monotonic() < deadline:
                time.sleep(0.02)
            assert fr._standby is not None, "run_standby did not boot"

            for _cycle in range(2):
                assert handle_camera_start(fr._standby) == 202
                deadline = time.monotonic() + 8
                while (fr._standby.state() != "closed"
                       and time.monotonic() < deadline):
                    time.sleep(0.02)
                assert fr._standby.state() == "closed", "cycle did not close"

            fr._shutdown_requested.set()
            thread.join(6)
            assert not thread.is_alive(), "run_standby did not exit"

        assert len(calls) == 2, f"reload calls: {len(calls)}"
        wanted = "[STANDBY] faces reloaded: 2 students, 3 prints"
        printed = [ln for ln in buf.getvalue().splitlines()
                   if ln.startswith("[STANDBY] faces reloaded:")]
        assert printed == [wanted, wanted], printed
        print("RELOAD_CALLS", len(calls), file=sys.stderr)
        print("DRIVER OK", file=sys.stderr)
    ''')

    def test_reload_called_once_per_open(self):
        py_exe = shutil.which('py')
        if py_exe is None:
            self.skipTest('py launcher not found')
        edge_dir = Path(__file__).resolve().parent.parent
        driver = self.DRIVER_TEMPLATE.replace('__EDGE_DIR__', str(edge_dir))
        # A fixed temp name, overwritten on every run: nothing is ever
        # deleted (rule), nothing accumulates.
        driver_path = os.path.join(tempfile.gettempdir(), 'w15_reload_driver.py')
        with open(driver_path, 'w', encoding='utf-8') as fh:
            fh.write(driver)
        env = dict(os.environ)
        env['PRISM_STANDBY'] = '1'
        env.pop('PYTHONSTARTUP', None)
        proc = subprocess.run(
            [py_exe, driver_path],
            cwd=str(edge_dir),
            env=env,
            capture_output=True,
            text=True,
            timeout=90,
        )
        self.assertEqual(
            proc.returncode, 0,
            f'driver failed ({proc.returncode}):\n{proc.stdout}\n{proc.stderr}')
        self.assertIn('RELOAD_CALLS 2', proc.stderr)
        self.assertIn('DRIVER OK', proc.stderr)


if __name__ == "__main__":
    unittest.main()
