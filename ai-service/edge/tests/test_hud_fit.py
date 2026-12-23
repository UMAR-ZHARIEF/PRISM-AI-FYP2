"""Unit tests for fit_text_scale() in face_recognition.py: the helper that
shrinks the top HUD banner until it fits inside the camera picture (no
cut-off text at the right edge). The per-face name and score lines never
shrink: they draw at full HUD_SCALE.

cv2.getTextSize is mocked with a width that is linear in the scale, so the
tests need no real fonts and no camera.

Run from ai-service/edge:
    py -m unittest tests.test_hud_fit -v
"""

import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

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
    "prism_face_recognition_hud_fit", EDGE_DIR / "face_recognition.py")
fr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fr)


def linear_text_size(px_per_char):
    """A cv2.getTextSize stand-in: width = px_per_char * len(text) * scale.

    Width grows linearly with both the text length and the scale, which is
    the shape of real font metrics, so the mock stays honest for fitting.
    """
    def fake_get_text_size(text, font_face, font_scale, thickness):
        width = round(px_per_char * len(text) * font_scale)
        return ((width, 20), 5)

    return fake_get_text_size


class TestFitTextScale(unittest.TestCase):
    def _install_mock(self, px_per_char):
        patcher = mock.patch.object(fr.cv2, "getTextSize",
                                    linear_text_size(px_per_char),
                                    create=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_returns_base_scale_when_text_fits(self):
        self._install_mock(px_per_char=100)
        # Two chars at scale 1.56: 100 * 2 * 1.56 = 312 px, inside 500 px.
        self.assertEqual(
            fr.fit_text_scale("OK", fr.cv2.FONT_HERSHEY_SIMPLEX, 1.56, 2, 500),
            1.56)

    def test_returns_smaller_scale_when_text_does_not_fit(self):
        self._install_mock(px_per_char=200)
        # Two chars at scale 1.56: 624 px, over 500 px; 1.2 gives 480 px.
        self.assertEqual(
            fr.fit_text_scale("OK", fr.cv2.FONT_HERSHEY_SIMPLEX, 1.56, 2, 500),
            1.2)

    def test_never_returns_below_floor(self):
        self._install_mock(px_per_char=1000)
        # 2000 px at scale 1.0 never fits 500 px: the floor must hold.
        self.assertEqual(
            fr.fit_text_scale("OK", fr.cv2.FONT_HERSHEY_SIMPLEX, 1.56, 2, 500),
            0.6)
        # An explicit floor is honoured too.
        self.assertEqual(
            fr.fit_text_scale("OK", fr.cv2.FONT_HERSHEY_SIMPLEX, 1.56, 2, 500,
                              floor=0.9),
            0.9)

    def test_longer_text_never_gets_larger_scale_than_shorter(self):
        self._install_mock(px_per_char=30)
        font = fr.cv2.FONT_HERSHEY_SIMPLEX
        room = 400
        short = fr.fit_text_scale("Name", font, 1.56, 2, room)
        longer = fr.fit_text_scale("A much longer name", font, 1.56, 2, room)
        self.assertGreaterEqual(short, longer)
        # A mid-length label must sit between the two, same room.
        mid = fr.fit_text_scale("A longer label", font, 1.56, 2, room)
        self.assertGreaterEqual(short, mid)
        self.assertGreaterEqual(mid, longer)


if __name__ == "__main__":
    unittest.main()
