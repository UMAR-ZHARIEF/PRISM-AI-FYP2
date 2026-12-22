"""Tests for camera_feed.py. Mocks only: no camera is ever opened here."""

import io
import sys
import time
import unittest
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import camera_feed  # noqa: E402
import camera_source  # noqa: E402


def _fake_cap(opened=True):
    """A VideoCapture stand-in: isOpened as given, reads return instantly
    with an empty picture (no pixels, so brightness stays None)."""
    cap = mock.Mock()
    cap.isOpened.return_value = opened
    cap.read.return_value = (True, None)
    return cap


class _CountingCap:
    """A fake capture that produces `total` frames with increasing ids
    (the id is stored as the pixel value) and then reports no frame."""

    def __init__(self, total=12):
        self.total = total
        self.sent = 0

    def read(self):
        if self.sent >= self.total:
            return (False, None)
        self.sent += 1
        return (True, np.full((2, 2, 3), self.sent, dtype=np.uint8))

    def set(self, *_args):
        return True


def _wait_for(predicate, timeout=2.0, step=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(step)
    return False


class FrameReaderTests(unittest.TestCase):
    def test_latest_is_empty_before_the_first_frame(self):
        reader = camera_feed.FrameReader(mock.Mock())  # never started
        self.assertEqual(reader.latest(), (None, None, 0))
        self.assertFalse(reader.wait_new(0, 0.05))
        self.assertEqual(reader.frames_read, 0)

    def test_latest_returns_newest_and_counts_drops(self):
        # A slow consumer: the reader races ahead through all 12 frames
        # before the first latest() call, so the newest id must come back
        # and the skipped frames must be counted.
        cap = _CountingCap(total=12)
        reader = camera_feed.FrameReader(cap)
        reader.start()
        try:
            self.assertTrue(_wait_for(lambda: reader.frames_read >= 12))
            frame, read_at, seq = reader.latest()
            self.assertEqual(seq, 12)
            self.assertEqual(int(frame[0, 0, 0]), 12)
            self.assertIsNotNone(read_at)
            self.assertEqual(reader.frames_dropped, 11)
            # Handing out the same frame again skips nothing.
            _, _, seq_again = reader.latest()
            self.assertEqual(seq_again, 12)
            self.assertEqual(reader.frames_dropped, 11)
        finally:
            reader.stop()

    def test_wait_new_returns_when_a_frame_arrives(self):
        cap = _CountingCap(total=3)
        reader = camera_feed.FrameReader(cap)
        reader.start()
        try:
            self.assertTrue(reader.wait_new(0, 2.0))
            self.assertGreaterEqual(reader.latest()[2], 1)
        finally:
            reader.stop()

    def test_stop_returns_when_a_read_hangs(self):
        cap = mock.Mock()
        cap.set.return_value = True

        def hanging_read(*_args):
            time.sleep(3.0)
            return (False, None)

        cap.read.side_effect = hanging_read
        with mock.patch.object(camera_source, "READ_LIMIT_S", 0.2):
            reader = camera_feed.FrameReader(cap)
            reader.start()
            time.sleep(0.05)
            started = time.monotonic()
            reader.stop()
            elapsed = time.monotonic() - started
        self.assertFalse(reader.is_alive())
        # The bounded read (0.2 s) ends the loop, so stop never waits for
        # the 3 s hang.
        self.assertLess(elapsed, 2.5)

    def test_reader_sets_buffersize_to_one(self):
        cap = mock.Mock()
        cap.set.return_value = True
        camera_feed.FrameReader(cap)
        cap.set.assert_called_once_with(cv2.CAP_PROP_BUFFERSIZE, 1)


class ChooseCaptureTests(unittest.TestCase):
    """choose_capture is tested with measure_route mocked (so the fps of
    every route is fixed). The mock opens through the patched VideoCapture
    exactly like the real measure_route does (one open per opened route,
    same arguments) and hands back the still-open capture, so the tests
    count the open calls and see which capture is kept, released or
    reopened. Every open that is not kept goes back through
    camera_source.release_capture (patched, so no real camera call)."""

    def setUp(self):
        # The remembered route (LAST_GOOD_ROUTE) is module state that a
        # keep writes: every test starts with no remembered route, so the
        # walks below stay exactly the walks these tests were written for
        # (the remembered path itself is covered by RememberedRouteTests).
        patcher = mock.patch.object(camera_feed, "LAST_GOOD_ROUTE", None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _measure_mock(self, plan):
        """plan: {(route_name, backend): (opened, fps, brightness)}."""

        def fake_measure(source, route_name, backend, seconds=None):
            opened, fps, brightness = plan[(route_name, backend)]
            entry = {"route": route_name, "opened": opened, "fps": fps,
                     "brightness": brightness,
                     "first_frame_s": 0.01 if opened else None,
                     "cap": None}
            if opened:
                open_args = (source,) if backend is None else (source, backend)
                entry["cap"] = camera_source.cv2.VideoCapture(*open_args)
            return entry

        return mock.patch.object(camera_feed, "measure_route",
                                 side_effect=fake_measure)

    def test_first_good_route_is_kept_without_any_later_open(self):
        # The first route reaches GOOD_FPS: it is kept as it is; the later
        # routes are never measured and VideoCapture is never called again
        # (no release of the kept capture, no reopen). One walk in all,
        # and no dark-camera wait line.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 30.0, 118.0),
            ("MSMF", cv2.CAP_MSMF): (True, 30.0, 118.0),
            ("default", None): (True, 30.0, 118.0),
        }
        cap_a, cap_b, cap_c = _fake_cap(), _fake_cap(), _fake_cap()
        with self._measure_mock(plan), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[cap_a, cap_b, cap_c]) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, cap_a)
            # One open: the measurement's own open of route A. Nothing later.
            vc.assert_called_once_with(0, cv2.CAP_DSHOW)
            release.assert_not_called()
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "DirectShow")
            self.assertEqual(camera_source.LAST_OPEN_INFO["fps"], 30.0)
            self.assertEqual(camera_source.LAST_OPEN_INFO["brightness"], 118.0)
            self.assertEqual(camera_source.LAST_OPEN_INFO["source"], "camera 0")
        self.assertIn("[ROUTE] kept DirectShow", out.getvalue())
        # A good first walk ends the rounds at once: no wait line, ever.
        self.assertNotIn("dark camera", out.getvalue())

    def test_slow_route_then_good_route_keeps_the_good_one(self):
        # 9 pictures a second, then 30: the walk opens A and B, releases A
        # (1 s limit) and keeps B. No third open: no reopen.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 9.0, 101.0),
            ("MSMF", cv2.CAP_MSMF): (True, 30.0, 118.0),
            ("default", None): (True, 30.0, 118.0),
        }
        cap_a, cap_b, cap_c = _fake_cap(), _fake_cap(), _fake_cap()
        with self._measure_mock(plan), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[cap_a, cap_b, cap_c]) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, cap_b)
            self.assertEqual(vc.call_args_list, [
                mock.call(0, cv2.CAP_DSHOW),
                mock.call(0, cv2.CAP_MSMF),
            ])
            release.assert_called_once_with(cap_a, timeout=1.0)
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "MSMF")
            self.assertEqual(camera_source.LAST_OPEN_INFO["fps"], 30.0)
        self.assertIn("[ROUTE] kept MSMF", out.getvalue())

    def test_best_slow_route_is_reopened_when_nothing_reaches_good_fps(self):
        # 9, then 12, then a route that never opens: nothing reaches
        # GOOD_FPS, so the 12 route (best of the slow ones) is reopened:
        # the third VideoCapture call, with MSMF's arguments again.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 9.0, 101.0),
            ("MSMF", cv2.CAP_MSMF): (True, 12.0, 110.0),
            ("default", None): (False, 0.0, None),
        }
        cap_a, cap_b = _fake_cap(), _fake_cap()
        reopened = _fake_cap()
        with self._measure_mock(plan), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[cap_a, cap_b, reopened]) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, reopened)
            self.assertEqual(vc.call_args_list, [
                mock.call(0, cv2.CAP_DSHOW),
                mock.call(0, cv2.CAP_MSMF),
                mock.call(0, cv2.CAP_MSMF),
            ])
            self.assertEqual(release.call_args_list, [
                mock.call(cap_a, timeout=1.0),
                mock.call(cap_b, timeout=1.0),
            ])
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "MSMF")
            self.assertEqual(camera_source.LAST_OPEN_INFO["fps"], 12.0)
        self.assertIn("[ROUTE] reopened MSMF (best of the slow ones)",
                      out.getvalue())

    def _walk_plans_mock(self, walk_plans):
        """walk_plans: one plan dict per walk of the routes, consumed in
        order (a walk that keeps a route ends the rounds, so later plans
        may stay unused). Every walk starts at the first INDEX_ROUTES
        route, which is where the plan index advances. Beyond the list,
        the last plan is reused (an all-dark camera walks the same plan
        every round)."""
        state = {"walk": 0, "seen_first": False}

        def fake_measure(source, route_name, backend, seconds=None):
            if route_name == camera_source.INDEX_ROUTES[0][0]:
                if state["seen_first"]:
                    state["walk"] += 1
                state["seen_first"] = True
            plan = walk_plans[min(state["walk"], len(walk_plans) - 1)]
            opened, fps, brightness = plan[(route_name, backend)]
            entry = {"route": route_name, "opened": opened, "fps": fps,
                     "brightness": brightness,
                     "first_frame_s": 0.01 if opened else None,
                     "cap": None}
            if opened:
                open_args = (source,) if backend is None else (source, backend)
                entry["cap"] = camera_source.cv2.VideoCapture(*open_args)
            return entry

        return mock.patch.object(camera_feed, "measure_route",
                                 side_effect=fake_measure)

    # The dark plan of round 5 (2026-12-21): every route opens but no
    # route passes (one black picture at 1.0 pictures a second, the other
    # two no first picture).
    _DARK_PLAN = {
        ("DirectShow", cv2.CAP_DSHOW): (True, 1.0, 0.0),
        ("MSMF", cv2.CAP_MSMF): (True, 0.0, None),
        ("default", None): (True, 0.0, None),
    }

    def test_dark_first_walk_retried_and_kept_in_round_2(self):
        # No route passes in round 1; seconds later the same camera passes
        # at 30 pictures a second. The program waits DARK_RETRY_WAIT_S
        # (patched to 0 here) and walks the routes again inside the same
        # start: round 2's DirectShow capture is kept and the rounds end
        # at once (no round 3, no CameraError).
        good = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 30.0, 91.0),
            ("MSMF", cv2.CAP_MSMF): (True, 30.0, 118.0),
            ("default", None): (True, 30.0, 118.0),
        }
        caps = [_fake_cap() for _ in range(3)]  # round 1's three opens
        kept = _fake_cap()
        with self._walk_plans_mock([self._DARK_PLAN, good]), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_feed, "DARK_RETRY_WAIT_S", 0), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps + [kept]) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, kept)
            # Three opens in round 1, one in round 2 (kept at once).
            self.assertEqual(vc.call_count, 4)
            self.assertEqual(release.call_args_list, [
                mock.call(caps[0], timeout=1.0),
                mock.call(caps[1], timeout=1.0),
                mock.call(caps[2], timeout=1.0),
            ])
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "DirectShow")
            self.assertEqual(camera_source.LAST_OPEN_INFO["fps"], 30.0)
            self.assertEqual(camera_source.LAST_OPEN_INFO["brightness"], 91.0)
        text = out.getvalue()
        self.assertIn("[ROUTE] dark camera, waiting 0 s and trying again "
                      "(round 2 of 3)", text)
        self.assertNotIn("(round 3 of 3)", text)
        self.assertIn("[ROUTE] kept DirectShow", text)

    def test_all_rounds_dark_raises_camera_error_after_three_walks(self):
        # Every walk of all three rounds finds no route passing: after
        # DARK_RETRIES + 1 = 3 walks (9 opens in all) the same
        # gives-no-picture CameraError sentence is raised, with a wait line
        # before each new walk.
        caps = [_fake_cap() for _ in range(9)]
        with self._walk_plans_mock([self._DARK_PLAN]), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_feed, "DARK_RETRY_WAIT_S", 0), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            with self.assertRaises(camera_source.CameraError) as ctx:
                camera_feed.choose_capture(0)
            self.assertEqual(vc.call_count, 9)  # three walks x three routes
            self.assertEqual(release.call_count, 9)
        self.assertIn("gives no picture", str(ctx.exception))
        text = out.getvalue()
        self.assertIn("[ROUTE] dark camera, waiting 0 s and trying again "
                      "(round 2 of 3)", text)
        self.assertIn("[ROUTE] dark camera, waiting 0 s and trying again "
                      "(round 3 of 3)", text)
        self.assertNotIn("[ROUTE] kept", text)

    def test_no_route_reaches_min_fps_message(self):
        # One walk (DARK_RETRIES patched to 0): the retry rounds are
        # tested by the dark-camera tests above.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 3.0, None),
            ("MSMF", cv2.CAP_MSMF): (True, 3.0, None),
            ("default", None): (True, 3.0, None),
        }
        caps = [_fake_cap() for _ in range(3)]
        with self._measure_mock(plan), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_feed, "DARK_RETRIES", 0), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()):
            with self.assertRaises(camera_source.CameraError) as ctx:
                camera_feed.choose_capture(0)
        self.assertIn("gives no picture", str(ctx.exception))
        self.assertEqual(vc.call_count, 3)
        self.assertEqual(release.call_count, 3)  # every measured cap released

    def test_no_route_opens_message(self):
        # One walk (DARK_RETRIES patched to 0): the retry rounds are
        # tested by the dark-camera tests above.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (False, 0.0, None),
            ("MSMF", cv2.CAP_MSMF): (False, 0.0, None),
            ("default", None): (False, 0.0, None),
        }
        with self._measure_mock(plan), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_feed, "DARK_RETRIES", 0), \
                mock.patch.object(camera_source.cv2, "VideoCapture") as vc, \
                redirect_stdout(io.StringIO()):
            with self.assertRaises(camera_source.CameraError) as ctx:
                camera_feed.choose_capture(0)
        self.assertIn("could not be opened", str(ctx.exception))
        vc.assert_not_called()


class MeasureRouteLogTests(unittest.TestCase):
    """measure_route prints exactly one [ROUTE] line per measured route.
    The camera is a scripted mock and camera_feed.time is a fake clock
    (one fixed step per monotonic() call), so fps and the first-picture
    time are exact numbers no matter how fast the machine is. Mocks only:
    no camera is ever opened here. measure_route must NOT release: the
    caller owns the capture (choose_capture keeps or releases it)."""

    class _FakeClock:
        """time.monotonic stand-in: steps forward once per call."""

        def __init__(self, step):
            self._step = step
            self._t = 0.0

        def monotonic(self):
            self._t += self._step
            return self._t

    def _scripted_cap(self, frames_box):
        """An opened capture whose reads return (True, a black frame) for
        the first frames_box[0] calls, then (False, None) forever."""
        cap = mock.Mock()
        cap.isOpened.return_value = True

        def _read():
            if frames_box[0] > 0:
                frames_box[0] -= 1
                return (True, np.zeros((2, 2, 3), dtype=np.uint8))
            return (False, None)

        cap.read.side_effect = _read
        return cap

    def test_opened_route_line_with_fixed_numbers(self):
        # Fake clock step 0.1 s: the first picture takes 0.1 s, two more
        # frames arrive, then a read fails, so the rate is 2 pictures in
        # 0.4 s: 5.0 pictures a second, brightness 0 (black frame).
        cap = self._scripted_cap([3])
        with mock.patch.object(camera_source.cv2, "VideoCapture",
                               return_value=cap), \
                mock.patch.object(camera_feed, "time", self._FakeClock(0.1)), \
                redirect_stdout(io.StringIO()) as out:
            measured = camera_feed.measure_route(0, "DirectShow", cv2.CAP_DSHOW)
        self.assertEqual(out.getvalue().splitlines(), [
            "[ROUTE] DirectShow: opened, first picture 0.1 s, "
            "5.0 pictures a second, brightness 0"])
        self.assertTrue(measured["opened"])
        self.assertEqual(measured["fps"], 5.0)
        self.assertEqual(measured["first_frame_s"], 0.1)
        self.assertIs(measured["cap"], cap)
        cap.release.assert_not_called()  # releasing is the caller's job

    def test_not_opened_route_line(self):
        cap = mock.Mock()
        cap.isOpened.return_value = False
        with mock.patch.object(camera_source.cv2, "VideoCapture",
                               return_value=cap), \
                redirect_stdout(io.StringIO()) as out:
            measured = camera_feed.measure_route(0, "MSMF", cv2.CAP_MSMF)
        self.assertEqual(out.getvalue().splitlines(),
                         ["[ROUTE] MSMF: not opened"])
        self.assertFalse(measured["opened"])
        self.assertIs(measured["cap"], cap)
        cap.release.assert_not_called()

    def test_too_slow_first_picture_line(self):
        # Fake clock step 3.5 s: the first picture takes 3.5 s, over the
        # 3 s FIRST_FRAME_LIMIT_S, so the line carries "(too slow)"; the
        # rate window is already past its second at the first check, so
        # 0.0 pictures a second.
        cap = self._scripted_cap([1])
        with mock.patch.object(camera_source.cv2, "VideoCapture",
                               return_value=cap), \
                mock.patch.object(camera_feed, "time", self._FakeClock(3.5)), \
                redirect_stdout(io.StringIO()) as out:
            measured = camera_feed.measure_route(0, "default", None)
        self.assertEqual(out.getvalue().splitlines(), [
            "[ROUTE] default: opened, first picture 3.5 s (too slow), "
            "0.0 pictures a second, brightness 0"])
        self.assertEqual(measured["fps"], 0.0)
        self.assertIs(measured["cap"], cap)

    def test_remembered_line_shape(self):
        # The remembered attempt (see LAST_GOOD_ROUTE) prints "remembered, "
        # in front of the usual shape: same scripted camera and fake clock
        # as the tests above (the read failure ends the rate window, so the
        # numbers are exact: 2 frames in 0.4 s: 5.0 pictures a second).
        cap = self._scripted_cap([3])
        with mock.patch.object(camera_source.cv2, "VideoCapture",
                               return_value=cap), \
                mock.patch.object(camera_feed, "time", self._FakeClock(0.1)), \
                redirect_stdout(io.StringIO()) as out:
            measured = camera_feed.measure_route(0, "MSMF", cv2.CAP_MSMF,
                                                 remembered=True)
        self.assertEqual(out.getvalue().splitlines(), [
            "[ROUTE] MSMF: remembered, opened, first picture 0.1 s, "
            "5.0 pictures a second, brightness 0"])
        self.assertEqual(measured["fps"], 5.0)
        self.assertIs(measured["cap"], cap)


class RememberedRouteTests(unittest.TestCase):
    """The remembered route (LAST_GOOD_ROUTE) is tried first and alone.
    measure_route is mocked exactly like ChooseCaptureTests mocks it (the
    mock opens through the patched VideoCapture like the real measure_route
    and prints its line through the real _route_log_line), so the tests
    count the opens and read the printed lines. Mocks only: no camera is
    ever opened here."""

    def _measure_mock(self, plan):
        """plan: {(route_name, backend): (opened, fps, brightness)}."""

        def fake_measure(source, route_name, backend, seconds=None,
                         remembered=False):
            opened, fps, brightness = plan[(route_name, backend)]
            entry = {"route": route_name, "opened": opened, "fps": fps,
                     "brightness": brightness,
                     "first_frame_s": 0.01 if opened else None,
                     "cap": None}
            if opened:
                open_args = (source,) if backend is None else (source, backend)
                entry["cap"] = camera_source.cv2.VideoCapture(*open_args)
            print(camera_feed._route_log_line(route_name, entry,
                                              remembered=remembered),
                  flush=True)
            return entry

        return mock.patch.object(camera_feed, "measure_route",
                                 side_effect=fake_measure)

    def _remembered_state(self, route_name):
        """The production state right before a repeated Start: the route
        memory of the previous open plus the LAST_OPEN_INFO record that
        keep wrote (the memory is trusted only while that record still
        agrees on route and source, see camera_feed.LAST_GOOD_ROUTE)."""
        stack = ExitStack()
        stack.enter_context(
            mock.patch.object(camera_feed, "LAST_GOOD_ROUTE", route_name))
        stack.enter_context(mock.patch.dict(
            camera_source.LAST_OPEN_INFO,
            {"source": "camera 0", "route": route_name,
             "fps": 30.0, "brightness": 91.0}, clear=True))
        return stack

    def test_good_remembered_route_is_kept_alone(self):
        # MSMF is remembered and still good: it is opened, measured and
        # kept at once. VideoCapture is called exactly once (no other
        # route is measured, nothing released, nothing reopened) and both
        # lines carry the remembered wording.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 30.0, 118.0),
            ("MSMF", cv2.CAP_MSMF): (True, 30.2, 91.0),
            ("default", None): (True, 30.0, 118.0),
        }
        cap_msmf = _fake_cap()
        with self._remembered_state("MSMF"), \
                self._measure_mock(plan), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[cap_msmf]) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, cap_msmf)
            vc.assert_called_once_with(0, cv2.CAP_MSMF)
            release.assert_not_called()
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "MSMF")
            self.assertEqual(camera_source.LAST_OPEN_INFO["fps"], 30.2)
            self.assertEqual(camera_source.LAST_OPEN_INFO["brightness"], 91.0)
            self.assertEqual(camera_feed.LAST_GOOD_ROUTE, "MSMF")
        text = out.getvalue()
        self.assertIn("[ROUTE] MSMF: remembered, opened, first picture 0.01 s, "
                      "30.2 pictures a second, brightness 91", text)
        self.assertIn("[ROUTE] kept MSMF (remembered)", text)
        self.assertNotIn("[ROUTE] kept DirectShow", text)

    def test_dark_remembered_route_released_and_walk_keeps_another(self):
        # The remembered MSMF route measures 0.0 pictures a second (dark):
        # it is released with the 1 s limit and the walk runs over the
        # remaining routes in their order (DirectShow, default: MSMF is
        # not measured again in this open). The good DirectShow route is
        # kept and becomes the remembered one.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 30.0, 118.0),
            ("MSMF", cv2.CAP_MSMF): (True, 0.0, None),
            ("default", None): (True, 30.0, 118.0),
        }
        cap_msmf = _fake_cap()
        cap_dshow = _fake_cap()
        with self._remembered_state("MSMF"), \
                self._measure_mock(plan), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[cap_msmf, cap_dshow]) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, cap_dshow)
            self.assertEqual(vc.call_args_list, [
                mock.call(0, cv2.CAP_MSMF),
                mock.call(0, cv2.CAP_DSHOW),
            ])
            release.assert_called_once_with(cap_msmf, timeout=1.0)
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"],
                             "DirectShow")
            self.assertEqual(camera_feed.LAST_GOOD_ROUTE, "DirectShow")
        text = out.getvalue()
        self.assertIn("[ROUTE] MSMF: remembered, opened, first picture 0.01 s, "
                      "0.0 pictures a second, brightness 0", text)
        self.assertIn("[ROUTE] kept DirectShow", text)

    def test_remembered_route_dark_in_round_1_good_in_round_2(self):
        # The same-route recovery the dark rounds exist for: the
        # remembered MSMF route is dark at the remembered attempt (and
        # skipped in round 1's walk), and round 2 walks every route
        # again (the skip is round 1 only), so MSMF is measured there,
        # is good then, and is kept inside the same open (5 opens in
        # all: MSMF, DirectShow, default, DirectShow, MSMF).
        measured_routes = []
        msmf_measurements = []

        def fake_measure(source, route_name, backend, seconds=None,
                         remembered=False):
            measured_routes.append(route_name)
            if route_name == "MSMF":
                msmf_measurements.append(route_name)
                if len(msmf_measurements) == 1:
                    opened, fps, brightness = True, 0.0, None
                else:
                    opened, fps, brightness = True, 30.0, 91.0
            elif route_name == "DirectShow":
                opened, fps, brightness = True, 1.0, 0.0
            else:
                opened, fps, brightness = True, 0.0, None
            entry = {"route": route_name, "opened": opened, "fps": fps,
                     "brightness": brightness,
                     "first_frame_s": 0.01 if opened else None,
                     "cap": None}
            open_args = (source,) if backend is None else (source, backend)
            entry["cap"] = camera_source.cv2.VideoCapture(*open_args)
            print(camera_feed._route_log_line(route_name, entry,
                                              remembered=remembered),
                  flush=True)
            return entry

        caps = [_fake_cap() for _ in range(5)]
        with self._remembered_state("MSMF"), \
                mock.patch.object(camera_feed, "measure_route",
                                  side_effect=fake_measure), \
                mock.patch.object(camera_feed, "DARK_RETRY_WAIT_S", 0), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, caps[4])
            self.assertEqual(vc.call_args_list, [
                mock.call(0, cv2.CAP_MSMF),
                mock.call(0, cv2.CAP_DSHOW),
                mock.call(0),
                mock.call(0, cv2.CAP_DSHOW),
                mock.call(0, cv2.CAP_MSMF),
            ])
            self.assertEqual(release.call_count, 4)
            self.assertEqual(camera_feed.LAST_GOOD_ROUTE, "MSMF")
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "MSMF")
            self.assertEqual(camera_source.LAST_OPEN_INFO["fps"], 30.0)
            self.assertEqual(camera_source.LAST_OPEN_INFO["brightness"], 91.0)
            self.assertEqual(measured_routes,
                             ["MSMF", "DirectShow", "default",
                              "DirectShow", "MSMF"])
        text = out.getvalue()
        self.assertIn("[ROUTE] MSMF: remembered, opened, first picture 0.01 s, "
                      "0.0 pictures a second, brightness 0", text)
        self.assertIn("[ROUTE] dark camera, waiting 0 s and trying again "
                      "(round 2 of 3)", text)
        self.assertIn("[ROUTE] MSMF: opened, first picture 0.01 s, "
                      "30.0 pictures a second, brightness 91", text)
        self.assertIn("[ROUTE] kept MSMF", text)
        self.assertNotIn("(remembered)", text)
        self.assertNotIn("(round 3 of 3)", text)

    def test_not_opened_remembered_route_walks_the_others(self):
        # The remembered MSMF route does not even open: the line says
        # "remembered, not opened", nothing is released (no capture was
        # opened) and the walk keeps the good DirectShow route.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 30.0, 118.0),
            ("MSMF", cv2.CAP_MSMF): (False, 0.0, None),
            ("default", None): (True, 30.0, 118.0),
        }
        cap_dshow = _fake_cap()
        with self._remembered_state("MSMF"), \
                self._measure_mock(plan), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[cap_dshow]) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, cap_dshow)
            vc.assert_called_once_with(0, cv2.CAP_DSHOW)
            release.assert_not_called()
        text = out.getvalue()
        self.assertIn("[ROUTE] MSMF: remembered, not opened", text)
        self.assertIn("[ROUTE] kept DirectShow", text)

    def test_total_failure_clears_the_remembered_route(self):
        # Every route fails (the remembered MSMF route is dark, the others
        # stay below the usable bar): the gives-no-picture CameraError is
        # raised and LAST_GOOD_ROUTE is cleared, so the next open walks
        # every route again.
        plan = {
            ("DirectShow", cv2.CAP_DSHOW): (True, 1.0, 0.0),
            ("MSMF", cv2.CAP_MSMF): (True, 0.0, None),
            ("default", None): (True, 0.0, None),
        }
        caps = [_fake_cap() for _ in range(3)]
        with self._remembered_state("MSMF"), \
                self._measure_mock(plan), \
                mock.patch.object(camera_feed, "DARK_RETRIES", 0), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            with self.assertRaises(camera_source.CameraError) as ctx:
                camera_feed.choose_capture(0)
            self.assertIsNone(camera_feed.LAST_GOOD_ROUTE)
            self.assertEqual(vc.call_count, 3)
            self.assertEqual(release.call_count, 3)
        self.assertIn("gives no picture", str(ctx.exception))

    def test_dark_rounds_after_a_remembered_failure(self):
        # The remembered MSMF route stays dark; round 1's walk (DirectShow
        # at 1.0, below the usable bar; default dark; MSMF skipped in the
        # first round only) keeps nothing, and round 2 walks every route
        # again: its DirectShow is good and is kept before MSMF is
        # reached (4 opens in all: MSMF, DirectShow, default, DirectShow).
        measured_routes = []

        def fake_measure(source, route_name, backend, seconds=None,
                         remembered=False):
            measured_routes.append(route_name)
            if route_name == "MSMF":
                opened, fps, brightness = True, 0.0, None
            elif route_name == "DirectShow":
                if measured_routes.count("DirectShow") >= 2:
                    opened, fps, brightness = True, 30.0, 91.0
                else:
                    opened, fps, brightness = True, 1.0, 0.0
            else:
                opened, fps, brightness = True, 0.0, None
            entry = {"route": route_name, "opened": opened, "fps": fps,
                     "brightness": brightness,
                     "first_frame_s": 0.01 if opened else None,
                     "cap": None}
            open_args = (source,) if backend is None else (source, backend)
            entry["cap"] = camera_source.cv2.VideoCapture(*open_args)
            print(camera_feed._route_log_line(route_name, entry,
                                              remembered=remembered),
                  flush=True)
            return entry

        caps = [_fake_cap() for _ in range(4)]
        with self._remembered_state("MSMF"), \
                mock.patch.object(camera_feed, "measure_route",
                                  side_effect=fake_measure), \
                mock.patch.object(camera_feed, "DARK_RETRY_WAIT_S", 0), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps) as vc, \
                mock.patch.object(camera_source, "release_capture") as release, \
                redirect_stdout(io.StringIO()) as out:
            cap = camera_feed.choose_capture(0)
            self.assertIs(cap, caps[3])
            self.assertEqual(vc.call_count, 4)
            self.assertEqual(camera_feed.LAST_GOOD_ROUTE, "DirectShow")
            self.assertEqual(measured_routes,
                             ["MSMF", "DirectShow", "default", "DirectShow"])
            self.assertEqual(release.call_count, 3)
        text = out.getvalue()
        self.assertIn("[ROUTE] dark camera, waiting 0 s and trying again "
                      "(round 2 of 3)", text)
        self.assertNotIn("(round 3 of 3)", text)
        self.assertIn("[ROUTE] kept DirectShow", text)


class StreamPartHeaderTests(unittest.TestCase):
    def test_header_line_format(self):
        read_at = 1764700000.25
        header = camera_feed.stream_part_header(read_at)
        self.assertTrue(header.startswith("X-Captured-At: "))
        digits = header.split(":", 1)[1].strip()
        self.assertTrue(digits)
        self.assertTrue(digits.isdigit())
        self.assertEqual(int(digits), 1764700000250000)

    def test_no_frame_time_gives_no_header(self):
        self.assertIsNone(camera_feed.stream_part_header(None))


class FeedMetricsTests(unittest.TestCase):
    def test_line_shape_with_fixed_numbers(self):
        # 3 frames: read 100 ms apart (fps 20.0), delays 21/40/28 ms,
        # read gaps 40/60 ms, both above the 33.3 ms frame interval. No
        # best entry is fed, so the tail is "best match none"; the clock
        # is patched to a fixed local time.
        metrics = camera_feed.FeedMetrics(min_interval_s=0.0,
                                          frame_interval_s=1.0 / 30.0)
        metrics.feed(100.000, 100.021, 118.0)
        metrics.feed(100.040, 100.080, 118.0)
        metrics.feed(100.100, 100.128, 118.0)
        with mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_feed.time, "strftime",
                                  return_value="23:58:05"):
            camera_source.LAST_OPEN_INFO["route"] = "MSMF"
            line = metrics.line()
        self.assertEqual(
            line,
            "[FEED] 23:58:05 | fps 20.0 | camera to picture: avg 30 ms, max 40 ms "
            "| picture in buffer: avg 50 ms, max 60 ms | brightness 118 "
            "| route MSMF | best match none")

    def test_line_clock_prefix_shape(self):
        # The clock prefix carries the local time as HH:MM:SS (the time
        # function is patched here, so the shape check is deterministic).
        metrics = camera_feed.FeedMetrics(min_interval_s=0.0,
                                          frame_interval_s=1.0 / 30.0)
        metrics.feed(100.0, 100.02, 118.0)
        with mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                mock.patch.object(camera_feed.time, "strftime",
                                  return_value="07:05:09"):
            camera_source.LAST_OPEN_INFO["route"] = "MSMF"
            line = metrics.line()
        self.assertTrue(line.startswith("[FEED] 07:05:09 | fps "))
        self.assertRegex(line, r"^\[FEED\] \d{2}:\d{2}:\d{2} \| fps \d+\.\d \|")

    def test_line_best_match_tail_with_best_values(self):
        # Several names in the second: the line names the best score and
        # its name.
        metrics = camera_feed.FeedMetrics(min_interval_s=0.0,
                                          frame_interval_s=1.0 / 30.0)
        metrics.feed(100.000, 100.021, 118.0,
                     best={"name": "Test Student", "score": 0.42})
        metrics.feed(100.040, 100.080, 118.0,
                     best={"name": "Another Student", "score": 0.61})
        with mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True):
            camera_source.LAST_OPEN_INFO["route"] = "MSMF"
            line = metrics.line()
        self.assertTrue(line.endswith("| best match 0.61 Another Student"))

    def test_line_best_match_none_when_no_face(self):
        metrics = camera_feed.FeedMetrics(min_interval_s=0.0,
                                          frame_interval_s=1.0 / 30.0)
        metrics.feed(100.0, 100.02, 118.0)  # no best argument
        with mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True):
            camera_source.LAST_OPEN_INFO["route"] = "MSMF"
            line = metrics.line()
        self.assertTrue(line.endswith("| best match none"))

    def test_line_emits_at_most_once_per_second(self):
        metrics = camera_feed.FeedMetrics()  # default min_interval_s = 1.0
        metrics.feed(100.0, 100.02, 118.0)
        first = metrics.line()
        self.assertIsNotNone(first)
        metrics.feed(100.04, 100.06, 118.0)
        # Within the same second: no second line.
        self.assertIsNone(metrics.line())


class SetSteadyRateTests(unittest.TestCase):
    def test_asks_for_30(self):
        cap = mock.Mock()
        camera_feed.set_steady_rate(cap)
        cap.set.assert_called_once_with(cv2.CAP_PROP_FPS, 30.0)

    def test_never_raises_when_the_driver_refuses(self):
        cap = mock.Mock()
        cap.set.side_effect = RuntimeError("driver refused")
        camera_feed.set_steady_rate(cap)  # must not raise


class FrameBrightnessTests(unittest.TestCase):
    def test_gray_frame_gives_its_value(self):
        frame = np.full((40, 60, 3), 118, dtype=np.uint8)
        self.assertAlmostEqual(camera_feed.frame_brightness(frame), 118.0,
                               places=1)

    def test_garbage_gives_none(self):
        self.assertIsNone(camera_feed.frame_brightness(None))


if __name__ == "__main__":
    unittest.main()
