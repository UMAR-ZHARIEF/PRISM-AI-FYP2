"""Camera-free tests for the --tiled wiring in face_recognition.py.

The detector is always a mock: no camera, GPU or insightface needed.

Run from ai-service/edge:
    venv/Scripts/python.exe -m unittest discover -s tests -v
"""

import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))

for _dep in ("cv2", "requests"):
    try:
        __import__(_dep)
    except ImportError:
        sys.modules[_dep] = types.ModuleType(_dep)

import numpy as np  # noqa: E402

_spec = importlib.util.spec_from_file_location(
    "prism_face_recognition_tiled", EDGE_DIR / "face_recognition.py")
fr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fr)

HAS_CV2 = hasattr(sys.modules["cv2"], "resize")


class TestTiledFlag(unittest.TestCase):
    def test_flag_defaults_off(self):
        args = fr.build_arg_parser().parse_args([])
        self.assertFalse(args.tiled)

    def test_flag_turns_on(self):
        args = fr.build_arg_parser().parse_args(["--tiled", "--camera", "rtsp://x"])
        self.assertTrue(args.tiled)
        self.assertEqual(args.camera, "rtsp://x")


class TestDetectFaces(unittest.TestCase):
    def setUp(self):
        self.app = mock.Mock()
        self.app.get.return_value = ["normal-face"]
        self.frame = np.zeros((1080, 1920, 3), dtype=np.uint8)

    def test_default_uses_app_get(self):
        with mock.patch.object(fr, "get_faces_tiled") as tiled:
            faces = fr.detect_faces(self.app, self.frame)
        self.assertEqual(faces, ["normal-face"])
        self.app.get.assert_called_once_with(self.frame)
        tiled.assert_not_called()

    def test_tiled_uses_get_faces_tiled(self):
        with mock.patch.object(fr, "get_faces_tiled",
                               return_value=["tiled-face"]) as tiled:
            faces = fr.detect_faces(self.app, self.frame, tiled=True)
        self.assertEqual(faces, ["tiled-face"])
        tiled.assert_called_once_with(self.app, self.frame)
        self.app.get.assert_not_called()

    def test_worker_defaults_to_untiled(self):
        import inspect
        sig = inspect.signature(fr.ai_worker_loop)
        self.assertIs(sig.parameters["tiled"].default, False)


class TestResizeForTiled(unittest.TestCase):
    def test_narrow_frame_untouched(self):
        f = np.zeros((1080, 1920, 3), dtype=np.uint8)
        self.assertIs(fr.resize_for_tiled(f), f)
        small = np.zeros((480, 640, 3), dtype=np.uint8)
        self.assertIs(fr.resize_for_tiled(small), small)

    @unittest.skipUnless(HAS_CV2, "real OpenCV not installed")
    def test_4k_shrinks_to_1080p(self):
        f = np.zeros((2160, 3840, 3), dtype=np.uint8)
        self.assertEqual(fr.resize_for_tiled(f).shape, (1080, 1920, 3))

    @unittest.skipUnless(HAS_CV2, "real OpenCV not installed")
    def test_keeps_aspect_for_odd_size(self):
        f = np.zeros((1944, 2592, 3), dtype=np.uint8)  # 4:3, 5 MP
        out = fr.resize_for_tiled(f)
        self.assertEqual(out.shape[1], 1920)
        self.assertEqual(out.shape[0], 1440)


if __name__ == "__main__":
    unittest.main()
