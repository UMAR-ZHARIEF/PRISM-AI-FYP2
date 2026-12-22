"""Unit tests for build_stream_part(), the one-send multipart part builder in
face_recognition.py.

No camera, no network, no GPU: build_stream_part is a pure function over
bytes and a timestamp.

Run from ai-service/edge:
    py -m unittest discover -s tests -v
"""

import importlib.util
import re
import sys
import types
import unittest
from pathlib import Path

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))  # for `import gpu_check`


def _stub_if_missing(name):
    """Install an empty stand-in module when a heavy dep isn't installed."""
    try:
        __import__(name)
    except ImportError:
        sys.modules[name] = types.ModuleType(name)


for _dep in ("cv2", "requests"):
    _stub_if_missing(_dep)

# Load by file path under a unique name so the PyPI `face_recognition`
# package can never shadow the project file.
_spec = importlib.util.spec_from_file_location(
    "prism_face_recognition_stream_part", EDGE_DIR / "face_recognition.py")
fr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fr)

JPEG = b'\xff\xd8fake-jpeg-bytes'
# Seconds since the epoch; its micros value 1700000000250000 is exact in a
# float, so the expected header digits are pinned exactly.
CAPTURED_AT = 1700000000.25


class TestBuildStreamPart(unittest.TestCase):
    def test_starts_with_boundary_and_content_type(self):
        part = fr.build_stream_part(JPEG, None)
        self.assertTrue(part.startswith(b'--FRAME\r\nContent-Type: image/jpeg\r\n'))

    def test_captured_at_adds_digit_only_header_in_wire_order(self):
        part = fr.build_stream_part(JPEG, CAPTURED_AT)
        expected_head = (
            b'--FRAME\r\nContent-Type: image/jpeg\r\n'
            b'X-Captured-At: 1700000000250000\r\n'
            + f'Content-Length: {len(JPEG)}\r\n\r\n'.encode())
        self.assertTrue(part.startswith(expected_head))
        line = re.search(rb'X-Captured-At: (\d+)\r\n', part)
        self.assertIsNotNone(line)  # digits only, then the header ends
        self.assertEqual(line.group(1), b'1700000000250000')

    def test_none_captured_at_omits_header(self):
        part = fr.build_stream_part(JPEG, None)
        self.assertNotIn(b'X-Captured-At', part)

    def test_content_length_matches_jpeg_bytes(self):
        part = fr.build_stream_part(JPEG, CAPTURED_AT)
        self.assertIn(f'Content-Length: {len(JPEG)}\r\n'.encode(), part)

    def test_body_is_jpeg_bytes_and_part_ends_with_blank_line(self):
        part = fr.build_stream_part(JPEG, CAPTURED_AT)
        self.assertEqual(part.split(b'\r\n\r\n', 1)[1], JPEG + b'\r\n')
        self.assertTrue(part.endswith(JPEG + b'\r\n'))
        # Exactly one Content-Length header: the part is built once, whole.
        self.assertEqual(part.count(b'Content-Length'), 1)


if __name__ == '__main__':
    unittest.main()
