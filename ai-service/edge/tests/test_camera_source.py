"""Tests for camera_source.py. No real camera is opened: the URL test
points at a closed local port, and index opens are mocked."""

import io
import os
import sys
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import camera_feed  # noqa: E402
import camera_source  # noqa: E402
from camera_source import CameraError, describe_source, open_capture, parse_source  # noqa: E402


class ParseSourceTests(unittest.TestCase):
    def test_digit_string_is_index(self):
        self.assertEqual(parse_source("0"), 0)
        self.assertEqual(parse_source(" 2 "), 2)

    def test_int_passes_through(self):
        self.assertEqual(parse_source(1), 1)

    def test_url_and_path_stay_strings(self):
        url = "rtsp://user:pw@192.168.1.18:554/stream2"
        self.assertEqual(parse_source(url), url)
        self.assertEqual(parse_source("clip.mp4"), "clip.mp4")


class DescribeSourceTests(unittest.TestCase):
    def test_index(self):
        self.assertEqual(describe_source(0), "camera 0")

    def test_plain_url_unchanged(self):
        url = "rtsp://192.168.1.18:554/stream2"
        self.assertEqual(describe_source(url), url)

    def test_password_hidden(self):
        out = describe_source("rtsp://admin:secret@192.168.1.18:554/stream2")
        self.assertEqual(out, "rtsp://***@192.168.1.18:554/stream2")

    def test_password_with_at_and_slash_hidden(self):
        out = describe_source("rtsp://admin:p@ss/w@rd@192.168.1.18:554/stream2")
        self.assertEqual(out, "rtsp://***@192.168.1.18:554/stream2")
        for part in ("p@ss", "w@rd", "admin"):
            self.assertNotIn(part, out)

    def test_face_recognition_alias(self):
        # face_recognition.describe_camera must stay the same function.
        try:
            import face_recognition
        except Exception as exc:  # heavy deps missing
            self.skipTest(f"face_recognition not importable: {exc}")
        self.assertIs(face_recognition.describe_camera, describe_source)
        self.assertEqual(face_recognition.describe_camera("0"), "0")


def _fake_cap(opened=True, reads=True, read_delay=0.0):
    """A VideoCapture stand-in for mocked opens: reads return instantly,
    or after read_delay seconds, or never (reads=False)."""
    cap = mock.Mock()
    cap.isOpened.return_value = opened

    def _read(*_args, **_kwargs):
        if read_delay:
            time.sleep(read_delay)
        return (reads, None)

    cap.read.side_effect = _read
    return cap


class OpenCaptureIndexTests(unittest.TestCase):
    """Index opens are mocked and the probe limits are patched on the
    module, so every test here runs in well under a second.

    Since 2026-12-21 (second fix of the day) open_capture walks the routes
    in order and KEEPS the first route that reaches camera_feed.GOOD_FPS
    with no reopen (a release can hang in the driver for minutes, and the
    next open then meets a camera that is still held); when no route
    reaches GOOD_FPS, the best slower one is reopened. GOOD_FPS is patched
    to 1.0 in these tests so the keep decision is deterministic with the
    short MEASURE_S window (any route that delivers one picture in the
    window is kept); the default 25 is covered by the mocked
    choose_capture tests in test_camera_feed.py.
    """

    def _fast_probe(self, **overrides):
        values = {"PROBE_S": 0.05, "FIRST_FRAME_LIMIT_S": 1.0, "MIN_FPS": 5.0}
        values.update(overrides)
        return mock.patch.multiple(camera_source, **values)

    def _short_measure(self):
        return mock.patch.object(camera_feed, "MEASURE_S", 0.05)

    def _low_good_fps(self):
        return mock.patch.object(camera_feed, "GOOD_FPS", 1.0)

    def test_healthy_first_route_wins(self):
        cap_mock = _fake_cap(True)
        with self._fast_probe(), self._short_measure(), self._low_good_fps(), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                redirect_stdout(io.StringIO()), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[cap_mock]) as vc:
            cap = open_capture(0)
            self.assertIs(cap, cap_mock)
            # DirectShow is measured once and kept at once (it reaches
            # GOOD_FPS): no MSMF or default measure, no reopen.
            self.assertEqual(vc.call_args_list, [
                mock.call(0, camera_source.cv2.CAP_DSHOW),
            ])
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "DirectShow")
            self.assertEqual(camera_source.LAST_OPEN_INFO["source"], "camera 0")

    def test_slow_first_route_falls_back_to_next(self):
        # read_delay of 0.05 s means about 20 pictures a second, which fails
        # under the MIN_FPS of 500 patched for this test. Under the new rule
        # the slow route is released with the 1 s limit, the healthy MSMF
        # route reaches GOOD_FPS and is kept at once (no reopen). The
        # default route is closed here so it cannot matter anyway.
        slow = _fake_cap(True, read_delay=0.05)
        healthy = _fake_cap(True)
        with self._fast_probe(PROBE_S=0.1, MIN_FPS=500.0), \
                self._short_measure(), \
                self._low_good_fps(), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                redirect_stdout(io.StringIO()), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=[slow, healthy]) as vc:
            cap = open_capture(1)
            self.assertIs(cap, healthy)
            self.assertEqual(vc.call_args_list, [
                mock.call(1, camera_source.cv2.CAP_DSHOW),
                mock.call(1, camera_source.cv2.CAP_MSMF),
            ])
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "MSMF")

    def test_unopened_routes_are_skipped(self):
        healthy = _fake_cap(True)
        caps = [_fake_cap(False), _fake_cap(False), healthy]
        with self._fast_probe(), self._short_measure(), self._low_good_fps(), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                redirect_stdout(io.StringIO()), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps) as vc:
            cap = open_capture(2)
            self.assertIs(cap, healthy)
            # DirectShow and MSMF do not open (their caps are released with
            # the 1 s limit), the default route is measured, reaches
            # GOOD_FPS and is kept at once (no reopen).
            self.assertEqual(vc.call_args_list, [
                mock.call(2, camera_source.cv2.CAP_DSHOW),
                mock.call(2, camera_source.cv2.CAP_MSMF),
                mock.call(2),
            ])
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "default")

    def test_no_route_delivers_picture_message(self):
        caps = [_fake_cap(True, reads=False), _fake_cap(True, reads=False)]
        with self._fast_probe(), redirect_stdout(io.StringIO()), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps):
            with self.assertRaises(CameraError) as ctx:
                open_capture(0)
        self.assertIn("gives no picture", str(ctx.exception))

    def test_no_route_opens_message(self):
        caps = [_fake_cap(False), _fake_cap(False), _fake_cap(False)]
        with redirect_stdout(io.StringIO()), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=caps):
            with self.assertRaises(CameraError) as ctx:
                open_capture(0)
        self.assertIn("could not be opened", str(ctx.exception))


class OpenCaptureUrlTests(unittest.TestCase):
    def test_url_uses_ffmpeg_tcp_and_timeouts(self):
        cv2 = camera_source.cv2
        with mock.patch.multiple(camera_source, PROBE_S=0.05), \
                mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("OPENCV_FFMPEG_CAPTURE_OPTIONS", None)
            with mock.patch.object(cv2, "VideoCapture",
                                   return_value=_fake_cap(True)) as vc:
                open_capture("rtsp://x:y@127.0.0.1:1/s", timeout_ms=1234)
            self.assertEqual(os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"],
                             "rtsp_transport;tcp")
        vc.assert_called_once_with("rtsp://x:y@127.0.0.1:1/s", cv2.CAP_FFMPEG, [
            cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 1234,
            cv2.CAP_PROP_READ_TIMEOUT_MSEC, 1234,
        ])

    def test_url_raises_camera_error_when_first_read_fails(self):
        with mock.patch.object(camera_source.cv2, "VideoCapture",
                               return_value=_fake_cap(True, reads=False)):
            with self.assertRaises(CameraError) as ctx:
                open_capture("rtsp://x:y@127.0.0.1:1/s")
        self.assertIn("gave no picture", str(ctx.exception))

    def test_unreachable_url_fails_fast_without_fallback(self):
        real_vc = camera_source.cv2.VideoCapture
        calls = []

        def spy(*args):
            calls.append(args)
            return real_vc(*args)

        start = time.monotonic()
        with mock.patch.object(camera_source.cv2, "VideoCapture", side_effect=spy):
            with self.assertRaises(CameraError) as ctx:
                open_capture("rtsp://x:y@127.0.0.1:1/s")
        elapsed = time.monotonic() - start
        self.assertLess(elapsed, 12.5)
        self.assertEqual(len(calls), 1, "must not fall back to another backend/camera")
        self.assertIn("gave no picture", str(ctx.exception))
        print(f"\n  [unreachable RTSP] CameraError after {elapsed:.2f}s", file=sys.stderr)


class CallWithLimitTests(unittest.TestCase):
    """Direct checks on the call_with_limit contract."""

    def test_fast_call_returns_value(self):
        ok, value = camera_source.call_with_limit(lambda: "picture", 1.0)
        self.assertTrue(ok)
        self.assertEqual(value, "picture")

    def test_slow_call_reports_not_ok(self):
        start = time.monotonic()
        ok, value = camera_source.call_with_limit(time.sleep, 0.2, 3.0)
        elapsed = time.monotonic() - start
        self.assertFalse(ok)
        self.assertIsNone(value)
        self.assertLess(elapsed, 2.0)

    def test_exception_is_raised_again(self):
        def _boom():
            raise ValueError("driver went away")

        with self.assertRaises(ValueError):
            camera_source.call_with_limit(_boom, 1.0)


class BoundedCallTests(unittest.TestCase):
    """A camera call that never returns must fail instead of hanging the
    program (2026-12-21: Start AI stayed on "Starting up..." for minutes
    because one VideoCapture call never came back)."""

    def test_read_that_never_returns_fails_the_probe(self):
        cap = _fake_cap(True, read_delay=3.0)
        start = time.monotonic()
        with mock.patch.object(camera_source, "FIRST_FRAME_LIMIT_S", 0.2):
            ok, fps, reason = camera_source.probe(cap)
        elapsed = time.monotonic() - start
        self.assertFalse(ok)
        self.assertEqual(reason, "a camera call did not return")
        self.assertEqual(fps, 0.0)
        self.assertLess(elapsed, 2.0)

    def test_open_that_never_returns_tries_the_next_route(self):
        healthy = _fake_cap(True)
        calls = []

        def hanging_then_healthy(*args):
            calls.append(args)
            if len(calls) == 1:
                time.sleep(3.0)  # the bound cuts this open off
                return _fake_cap(True)
            return healthy

        start = time.monotonic()
        with mock.patch.multiple(camera_source, PROBE_S=0.05), \
                mock.patch.object(camera_feed, "MEASURE_S", 0.05), \
                mock.patch.object(camera_feed, "GOOD_FPS", 1.0), \
                mock.patch.dict(camera_source.LAST_OPEN_INFO, clear=True), \
                redirect_stdout(io.StringIO()), \
                mock.patch.object(camera_source, "OPEN_LIMIT_S", 0.2), \
                mock.patch.object(camera_source.cv2, "VideoCapture",
                                  side_effect=hanging_then_healthy):
            cap = open_capture(0)
            elapsed = time.monotonic() - start
            self.assertIs(cap, healthy)
            # The hung DirectShow open is skipped, MSMF is measured, reaches
            # GOOD_FPS and is kept at once (no default measure, no reopen).
            self.assertEqual(calls, [
                (0, camera_source.cv2.CAP_DSHOW),
                (0, camera_source.cv2.CAP_MSMF),
            ])
            self.assertEqual(camera_source.LAST_OPEN_INFO["route"], "MSMF")
        self.assertLess(elapsed, 2.0)


if __name__ == "__main__":
    unittest.main()
