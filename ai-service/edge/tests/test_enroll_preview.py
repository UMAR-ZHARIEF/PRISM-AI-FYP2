"""Unit tests for the enrolment overlay stream (enroll_capture_classroom.py)
and the helper's preview-stream routes (enroll_server.py).

Mocks only: no camera is opened, no window is opened, no socket is bound.
The drawing tests stand a mock cv2 module in through sys.modules; the sender
tests let the real encoder run on tiny frames and mock the HTTP client; the
helper route tests build the handler with __new__ and record its answers.
Run from ai-service/edge with the py launcher:
    py -m unittest discover -s tests -q
"""

import contextlib
import email
import io
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))

import enroll_capture_classroom as ecc  # noqa: E402
import enroll_server as es  # noqa: E402


POSE_KEYS = ["front", "left", "right", "up", "down"]


def fake_cv2():
    """A mock cv2 module: every call is recorded, nothing runs for real."""
    fake = mock.MagicMock(name="cv2")
    # getTextSize answers a fixed ((width, height), baseline) pair so the
    # centred-text math can unpack it.
    fake.getTextSize.return_value = ((120, 26), 4)
    return fake


class DrawEnrolOverlayTest(unittest.TestCase):
    """draw_enrol_overlay: the old window's drawing part, window gone.

    The overlay must return a copy of the frame's size with the frame
    itself untouched, for every pose key, and draw the arrow only for the
    poses the ARROW_ENDS rule gives one.
    """

    def test_returns_a_copy_of_the_same_size_and_leaves_the_frame_untouched(self):
        fake = fake_cv2()
        frame = np.full((48, 64, 3), 90, np.uint8)
        original = frame.copy()
        with mock.patch.dict(sys.modules, {"cv2": fake}):
            for pose in POSE_KEYS + [""]:
                out = ecc.draw_enrol_overlay(
                    frame, "prompt", ecc.arrow_for(pose), 2, 5, "Good",
                    bbox=[4, 4, 20, 30])
                self.assertEqual(out.shape, frame.shape)
                self.assertIsNot(out, frame)  # a copy is drawn on
                self.assertTrue(np.array_equal(frame, original))

    def test_arrows_are_drawn_only_for_poses_with_one(self):
        fake = fake_cv2()
        frame = np.zeros((48, 64, 3), np.uint8)
        with mock.patch.dict(sys.modules, {"cv2": fake}):
            ecc.draw_enrol_overlay(frame, "prompt", ecc.arrow_for("left"), 0, 5, "")
            self.assertEqual(fake.line.call_count, 1)
            self.assertEqual(fake.arrowedLine.call_count, 1)
            fake.reset_mock()
            ecc.draw_enrol_overlay(frame, "prompt", None, 0, 5, "")
            fake.line.assert_not_called()
            fake.arrowedLine.assert_not_called()

    def test_face_box_is_drawn_only_when_given(self):
        frame = np.zeros((48, 64, 3), np.uint8)
        fake = fake_cv2()
        with mock.patch.dict(sys.modules, {"cv2": fake}):
            ecc.draw_enrol_overlay(frame, "", None, 2, 5, "Good", bbox=[1, 2, 3, 4])
            self.assertEqual(fake.rectangle.call_count, 1)
            fake.reset_mock()
            ecc.draw_enrol_overlay(frame, "", None, 2, 5, "Good")
            fake.rectangle.assert_not_called()


class PreviewSenderTest(unittest.TestCase):
    """The sender keeps only the newest JPEG and never blocks the loop.

    A slow POST is abandoned with its own picture: the next tick's newer
    picture takes its place, and only the newest JPEG is ever handed to the
    helper. The capture loop itself never touches the POST: it only updates
    the overlay state, and this thread runs as a daemon beside it.
    """

    STATE = {
        "pose_label": "", "arrow": None, "captured": 0, "total": 0,
        "verdict_text": "", "bbox": None, "eval_width": 8,
    }

    def test_slow_post_is_abandoned_and_only_the_newest_jpeg_is_sent(self):
        # Three solid-colour frames: different pixels, so their JPEGs differ.
        frames = [np.full((8, 8, 3), v, np.uint8) for v in (10, 60, 110)]
        produced = {"n": 0}
        release = threading.Event()
        urlopen_calls = []

        def frame_getter():
            n = min(produced["n"], 2)
            return frames[n], n + 1, 1700000000.0 + n

        def slow_urlopen(req, timeout=None):
            urlopen_calls.append(req)
            if len(urlopen_calls) == 1:
                # The first POST is slow; while it runs the camera delivers
                # newer frames the guided loop would have evaluated.
                release.wait(timeout=5.0)
            return contextlib.nullcontext(io.BytesIO(b"ok"))

        sender = ecc.PreviewSender(50000, frame_getter, lambda: dict(self.STATE))
        try:
            with mock.patch.object(ecc.urllib.request, "urlopen",
                                   side_effect=slow_urlopen):
                sender.start()
                time.sleep(0.2)        # tick 1 posts frame 0 (slow)
                produced["n"] = 2      # frames 1 and 2 arrive meanwhile
                release.set()          # the slow POST is released
                deadline = time.monotonic() + 3.0
                while len(urlopen_calls) < 2 and time.monotonic() < deadline:
                    time.sleep(0.01)   # the next tick carries the newest frame
                sender.stop()
                sender.join(timeout=2.0)
            self.assertFalse(sender.is_alive())
            self.assertEqual(len(urlopen_calls), 2)
            self.assertIn("/preview_frame", urlopen_calls[0].full_url)
            # urllib capitalizes request header names: match case-insensitively.
            sent_headers = {k.lower(): v for k, v in urlopen_calls[0].headers.items()}
            self.assertEqual(sent_headers.get("x-prism-key"),
                             os.environ.get("AI_BRIDGE_KEY", ""))
            expected_last, _ = sender._draw_and_encode(frames[2], 1700000000.0 + 2)
            self.assertEqual(urlopen_calls[1].data, expected_last)
            self.assertNotEqual(urlopen_calls[0].data, expected_last)
        finally:
            sender.stop()

    def test_no_frame_means_no_post(self):
        urlopen_calls = []

        def frame_getter():
            return None, 0, None

        sender = ecc.PreviewSender(50000, frame_getter, lambda: dict(self.STATE))
        try:
            with mock.patch.object(ecc.urllib.request, "urlopen",
                                   side_effect=lambda *a, **k: urlopen_calls.append(a)):
                sender.start()
                time.sleep(0.2)
                sender.stop()
                sender.join(timeout=2.0)
            self.assertFalse(sender.is_alive())
            self.assertEqual(urlopen_calls, [])
        finally:
            sender.stop()

    def test_stream_frame_is_at_most_the_stream_width_and_the_box_is_scaled(self):
        sender = ecc.PreviewSender(50000, lambda: (None, 0, None), lambda: dict(self.STATE))
        frame = np.full((100, 2000, 3), 50, np.uint8)
        jpeg, captured = sender._draw_and_encode(frame, 1700000000.0)
        import cv2

        decoded = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        self.assertEqual(decoded.shape[1], ecc.STREAM_MAX_WIDTH)
        # The same microseconds format the recognition stream's part header
        # uses (camera_feed.stream_part_header).
        self.assertEqual(captured, "1700000000000000")

    def test_face_box_is_scaled_from_the_evaluated_width_to_the_stream_width(self):
        import cv2

        fake = fake_cv2()
        # The real resize runs (a MagicMock result would break the drawing
        # math below); only the calls are recorded through the fake.
        fake.resize.side_effect = lambda f, dsize, *a, **k: cv2.resize(f, dsize, *a, **k)
        fake.imencode.return_value = (True, mock.MagicMock(name="buf"))
        state = dict(self.STATE, bbox=[10, 5, 320, 25], eval_width=640)
        sender = ecc.PreviewSender(50000, lambda: (None, 0, None), lambda: state)
        frame = np.full((100, 2000, 3), 50, np.uint8)
        with mock.patch.dict(sys.modules, {"cv2": fake}):
            sender._draw_and_encode(frame, 1700000000.0)
        # 1280 / 640 = 2: the box moves to the stream frame's pixels.
        args = fake.rectangle.call_args[0]
        self.assertEqual(args[1], (20, 10))
        self.assertEqual(args[2], (660, 60))


class ArrowForTest(unittest.TestCase):
    """arrow_for: pure end offsets per pose.

    The left/right rule lives in the ARROW_ENDS comment in
    enroll_capture_classroom.py: the camera picture is not mirrored, so the
    pupil's own left is the picture's right side, the same direction the
    enrolment card's pose cue draws.
    """

    def test_front_and_unknown_have_no_arrow(self):
        self.assertIsNone(ecc.arrow_for("front"))
        self.assertIsNone(ecc.arrow_for(""))

    def test_up_and_down_point_along_the_vertical_axis(self):
        # Image y grows downward, so up is a negative dy and down positive.
        self.assertEqual(ecc.arrow_for("up"), (0, -1))
        self.assertEqual(ecc.arrow_for("down"), (0, 1))

    def test_left_and_right_point_to_opposite_sides(self):
        left, right = ecc.arrow_for("left"), ecc.arrow_for("right")
        self.assertNotEqual(left[0], 0)
        self.assertNotEqual(right[0], 0)
        self.assertEqual(left[0], -right[0])
        self.assertEqual(left[1], 0)
        self.assertEqual(right[1], 0)


def handler_with(headers_text):
    """An EnrollHandler built without a socket, with recorded answers.

    The answer plumbing (JSON bodies and the multipart response headers) is
    replaced by recorders, so a route can be driven handler-level with no
    socket, exactly where the code allows it.
    """
    handler = es.EnrollHandler.__new__(es.EnrollHandler)
    handler.headers = email.message_from_string(headers_text)
    handler.sent = []          # (status, payload) of every _send_json call
    handler.headers_sent = []  # the multipart response's status + headers
    handler._send_json = mock.Mock(
        side_effect=lambda status, payload: handler.sent.append((status, payload)))
    handler.send_response = mock.Mock(
        side_effect=lambda status: handler.headers_sent.append(("status", status)))
    handler.send_header = mock.Mock(
        side_effect=lambda name, value: handler.headers_sent.append((name, value)))
    handler.end_headers = mock.Mock()
    return handler


class BuildStreamPartTest(unittest.TestCase):
    """build_stream_part: one bytes buffer per picture, exact wire format.

    The recognition stream's delayed-ACK fix applied to the helper's
    stream: several small sends can each wait for the client's delayed
    ACK, one buffer cannot, so the part is built whole and written once.
    """

    def test_one_buffer_with_the_exact_wire_format(self):
        part = es.build_stream_part(b"fresh", "1700000000000000")
        self.assertEqual(
            part,
            b"--FRAME\r\nContent-Type: image/jpeg\r\n"
            b"X-Captured-At: 1700000000000000\r\n"
            b"Content-Length: 5\r\n\r\n"
            b"fresh\r\n",
        )

    def test_no_capture_stamp_when_unknown(self):
        part = es.build_stream_part(b"fresh", None)
        self.assertEqual(
            part,
            b"--FRAME\r\nContent-Type: image/jpeg\r\n"
            b"Content-Length: 5\r\n\r\n"
            b"fresh\r\n",
        )


class EnrollStreamRouteTest(unittest.TestCase):
    """The helper's /stream and /preview_frame routes, handler-level.

    No socket is bound: the handler is built with __new__ and its answer
    plumbing is recorded. The bridge key must fail closed; while no frame
    has arrived in the last 3 seconds the stream answers 503 with one plain
    sentence.
    """

    KEY = "bridge-test-key"
    SENTENCE = "No enrolment picture has arrived in the last 3 seconds."

    def _reset_preview(self):
        es._preview_jpeg = None
        es._preview_captured_at = None
        es._preview_at_monotonic = None

    def setUp(self):
        self._reset_preview()

    def tearDown(self):
        self._reset_preview()

    def test_stream_answers_503_with_the_sentence_while_no_frame_is_fresh(self):
        handler = handler_with("X-PRISM-Key: bridge-test-key\r\n")
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": self.KEY}):
            es._preview_jpeg = b"old"
            es._preview_at_monotonic = time.monotonic() - (es.PREVIEW_FRESH_SECONDS + 0.1)
            handler._handle_stream()
            self.assertEqual(handler.sent, [(503, {"error": self.SENTENCE})])
            handler.headers_sent = []
            handler.sent = []
            # No frame at all yet: the same sentence.
            self._reset_preview()
            handler._handle_stream()
            self.assertEqual(handler.sent, [(503, {"error": self.SENTENCE})])

    def test_stream_refuses_a_wrong_or_missing_bridge_key(self):
        handler = handler_with("X-PRISM-Key: wrong\r\n")
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": self.KEY}):
            es._preview_jpeg = b"fresh"
            es._preview_at_monotonic = time.monotonic()
            handler._handle_stream()
        self.assertEqual(handler.sent[0][0], 403)
        # Unset key: fail closed, exactly like the recognition /shutdown.
        handler = handler_with("X-PRISM-Key: anything\r\n")
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": ""}):
            handler._handle_stream()
        self.assertEqual(handler.sent[0][0], 403)

    def test_fresh_stream_sends_multipart_headers_and_one_full_part(self):
        class PartRecorder:
            """Records writes; breaks the connection when asked to."""

            def __init__(self, break_after):
                self.writes = []
                self.break_after = break_after

            def write(self, data):
                self.writes.append(bytes(data))
                if len(self.writes) >= self.break_after:
                    raise BrokenPipeError("browser left")

        handler = handler_with("X-PRISM-Key: bridge-test-key\r\n")
        # The whole picture is one send: the recorder breaks on the SECOND
        # write, the first write of the next part.
        handler.wfile = PartRecorder(break_after=2)
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": self.KEY}):
            es._preview_jpeg = b"fresh"
            es._preview_captured_at = "1700000000000000"
            es._preview_at_monotonic = time.monotonic()
            handler._handle_stream()
        types = [v for (n, v) in handler.headers_sent if n == "Content-Type"]
        self.assertEqual(handler.headers_sent[0], ("status", 200))
        self.assertEqual(types[0], "multipart/x-mixed-replace; boundary=FRAME")
        # Exactly one full part in ONE write (boundary, per-part type,
        # capture stamp, length, bytes, terminator), then the next part's
        # write broke the fake connection.
        self.assertEqual(
            handler.wfile.writes[0],
            b"--FRAME\r\nContent-Type: image/jpeg\r\n"
            b"X-Captured-At: 1700000000000000\r\n"
            b"Content-Length: 5\r\n\r\n"
            b"fresh\r\n",
        )
        self.assertEqual(len(handler.wfile.writes), 2)

    def test_preview_frame_stores_the_newest_jpeg_and_echoes_the_stamp(self):
        handler = handler_with(
            "X-PRISM-Key: bridge-test-key\r\n"
            "X-Captured-At: 1700000000000000\r\n"
            "Content-Length: 5\r\n")
        handler.rfile = io.BytesIO(b"hello")
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": self.KEY}):
            handler._handle_preview_frame()
        self.assertEqual(es._preview_jpeg, b"hello")
        self.assertEqual(es._preview_captured_at, "1700000000000000")
        self.assertIsNotNone(es._preview_at_monotonic)
        self.assertEqual(handler.sent, [(200, {"ok": True})])

    def test_preview_frame_refuses_a_wrong_key_or_an_empty_body(self):
        handler = handler_with("X-PRISM-Key: wrong\r\nContent-Length: 5\r\n")
        handler.rfile = io.BytesIO(b"hello")
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": self.KEY}):
            handler._handle_preview_frame()
        self.assertEqual(handler.sent[0][0], 403)
        self.assertIsNone(es._preview_jpeg)
        # Right key, no body: refused, nothing stored.
        handler = handler_with("X-PRISM-Key: bridge-test-key\r\n")
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": self.KEY}):
            handler._handle_preview_frame()
        self.assertEqual(handler.sent[0][0], 400)
        self.assertIsNone(es._preview_jpeg)

    def test_preview_frame_drops_an_unparseable_capture_stamp(self):
        handler = handler_with(
            "X-PRISM-Key: bridge-test-key\r\n"
            "X-Captured-At: not-a-number\r\n"
            "Content-Length: 3\r\n")
        handler.rfile = io.BytesIO(b"abc")
        with mock.patch.dict(os.environ, {"AI_BRIDGE_KEY": self.KEY}):
            handler._handle_preview_frame()
        self.assertEqual(es._preview_jpeg, b"abc")
        self.assertIsNone(es._preview_captured_at)


if __name__ == "__main__":
    unittest.main()
