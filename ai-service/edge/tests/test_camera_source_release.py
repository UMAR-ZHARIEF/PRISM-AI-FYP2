"""Unit tests of camera_source.release_capture (a release with a limit).

No camera: a stand-in object whose release() returns at once or never.
Run from ai-service/edge with the py launcher:
    py -m unittest discover -s tests -q
"""

import sys
import time
import unittest
from pathlib import Path

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))

from camera_source import release_capture  # noqa: E402


class FakeCap:
    """release() sleeps `delay` seconds, then records that it ran."""

    def __init__(self, delay):
        self.delay = delay
        self.released = False

    def release(self):
        time.sleep(self.delay)
        self.released = True


class ReleaseCaptureTests(unittest.TestCase):
    def test_a_release_that_answers_is_reported(self):
        cap = FakeCap(0)
        self.assertTrue(release_capture(cap, timeout=2.0))
        self.assertTrue(cap.released)

    def test_a_release_that_never_answers_ends_the_wait_at_the_limit(self):
        cap = FakeCap(30)
        started = time.monotonic()
        self.assertFalse(release_capture(cap, timeout=0.2))
        waited = time.monotonic() - started
        self.assertLess(waited, 2.0)
        self.assertFalse(cap.released)

    def test_a_release_that_raises_counts_as_answered(self):
        class Broken:
            def release(self):
                raise RuntimeError("driver gone")
        self.assertTrue(release_capture(Broken(), timeout=2.0))


if __name__ == '__main__':
    unittest.main()
