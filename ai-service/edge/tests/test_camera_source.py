"""Tests for camera_source.py. No real camera is opened: the URL test
points at a closed local port, and index opens are mocked."""

import os
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import camera_source  # noqa: E402
from camera_source import describe_source, open_capture, parse_source  # noqa: E402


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


class OpenCaptureIndexTests(unittest.TestCase):
    def _fake_cap(self, opened):
        cap = mock.Mock()
        cap.isOpened.return_value = opened
        return cap

    def test_dshow_first(self):
        with mock.patch.object(camera_source.cv2, "VideoCapture",
                               return_value=self._fake_cap(True)) as vc:
            open_capture(0)
        vc.assert_called_once_with(0, camera_source.cv2.CAP_DSHOW)

    def test_falls_back_to_default_backend_same_index(self):
        caps = [self._fake_cap(False), self._fake_cap(True)]
        with mock.patch.object(camera_source.cv2, "VideoCapture",
                               side_effect=caps) as vc:
            cap = open_capture(1)
        self.assertIs(cap, caps[1])
        self.assertEqual(vc.call_args_list,
                         [mock.call(1, camera_source.cv2.CAP_DSHOW), mock.call(1)])


class OpenCaptureUrlTests(unittest.TestCase):
    def test_url_uses_ffmpeg_tcp_and_timeouts(self):
        cv2 = camera_source.cv2
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("OPENCV_FFMPEG_CAPTURE_OPTIONS", None)
            with mock.patch.object(cv2, "VideoCapture") as vc:
                open_capture("rtsp://x:y@127.0.0.1:1/s", timeout_ms=1234)
            self.assertEqual(os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"],
                             "rtsp_transport;tcp")
        vc.assert_called_once_with("rtsp://x:y@127.0.0.1:1/s", cv2.CAP_FFMPEG, [
            cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 1234,
            cv2.CAP_PROP_READ_TIMEOUT_MSEC, 1234,
        ])

    def test_unreachable_url_fails_fast_without_fallback(self):
        real_vc = camera_source.cv2.VideoCapture
        calls = []

        def spy(*args):
            calls.append(args)
            return real_vc(*args)

        start = time.monotonic()
        with mock.patch.object(camera_source.cv2, "VideoCapture", side_effect=spy):
            cap = open_capture("rtsp://x:y@127.0.0.1:1/s")
        elapsed = time.monotonic() - start
        try:
            self.assertFalse(cap.isOpened())
        finally:
            cap.release()
        self.assertLess(elapsed, 12.5)
        self.assertEqual(len(calls), 1, "must not fall back to another backend/camera")
        print(f"\n  [unreachable RTSP] not opened after {elapsed:.2f}s", file=sys.stderr)


if __name__ == "__main__":
    unittest.main()
