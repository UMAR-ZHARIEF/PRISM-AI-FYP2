"""Unit test for the top banner strip geometry drawn by draw_hud() in
face_recognition.py.

The strip must be exactly the text height plus one even 10 px margin above
and one below, at every frame width: nothing else in the picture changes.
The test draws the HUD on a black synthetic frame, then raster-scans the
strip rows and the ink rows with numpy and compares them.

No camera, no network, no database.

Run from ai-service/edge:
    py -m unittest tests.test_hud_strip_geometry -v
"""

import importlib.util
import sys
import types
import unittest
from pathlib import Path

import numpy as np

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
    "prism_face_recognition_hud_strip", EDGE_DIR / "face_recognition.py")
fr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fr)

MARGIN = 10


class TestHudStripGeometry(unittest.TestCase):
    def _scan_strip(self, width, height):
        """Draw the HUD on a black frame and return (strip_h, ink_top,
        ink_bottom) as row indices counted from the top of the frame."""
        frame = np.zeros((height, width, 3), np.uint8)
        fr.draw_hud(frame, fps=29.7, face_count=1, recognized_count=1,
                    engaged_count=1, engaged_total=1)
        bg = np.array(fr.COLORS["header_bg"], dtype=np.uint8)
        info = np.array(fr.COLORS["info"], dtype=np.uint8)

        strip_rows = np.where((frame == bg).all(axis=2).any(axis=1))[0]
        ink_rows = np.where((frame == info).all(axis=2).any(axis=1))[0]
        self.assertGreater(len(strip_rows), 0, "no strip drawn")
        self.assertGreater(len(ink_rows), 0, "no banner text drawn")
        self.assertEqual(int(strip_rows[0]), 0, "strip must start at row 0")
        self.assertEqual(int(strip_rows[-1]) - int(strip_rows[0]) + 1,
                         len(strip_rows), "strip rows must be contiguous")
        self.assertLessEqual(int(ink_rows[-1]), int(strip_rows[-1]),
                             "ink must sit inside the strip")
        return len(strip_rows), int(ink_rows[0]), int(ink_rows[-1])

    def _check_size(self, width, height):
        strip_h, ink_top, ink_bottom = self._scan_strip(width, height)
        ink_h = ink_bottom - ink_top + 1
        self.assertEqual(strip_h, ink_h + 2 * MARGIN,
                         f"{width}x{height}: strip {strip_h} px vs ink "
                         f"{ink_h} px")
        self.assertEqual(ink_top, MARGIN,
                         f"{width}x{height}: {ink_top} px above the ink")
        self.assertEqual(strip_h - 1 - ink_bottom, MARGIN,
                         f"{width}x{height}: "
                         f"{strip_h - 1 - ink_bottom} px below the ink")

    def test_even_margins_at_640x480(self):
        # The banner hits the 0.6 scale floor here: smallest text case.
        self._check_size(640, 480)

    def test_even_margins_at_1280x720(self):
        # The size the camera driver opened on 28 December: larger text.
        self._check_size(1280, 720)


if __name__ == "__main__":
    unittest.main()
