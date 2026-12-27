"""Unit tests for engagement_counts(), the HUD's "Engaged: x/y" counter in
face_recognition.py.

No camera, no network, no database, no GPU.

Run from ai-service/edge:
    venv/Scripts/python.exe -m unittest discover -s tests -v
"""

import importlib.util
import sys
import time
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
    "prism_face_recognition_hud", EDGE_DIR / "face_recognition.py")
fr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fr)


def entry(name="Ali", emotion=None, state=None, looking_away=False):
    """A results entry with the fields ai_worker_loop fills in."""
    return {"name": name, "emotion": emotion, "engagement_state": state,
            "looking_away": looking_away, "student_uuid": f"uuid-{name}"}


class TestEngagementCounts(unittest.TestCase):
    def setUp(self):
        # Every parent allows feeling readings here, Unknown's uuid included;
        # test_feelings_permission.py covers the faces without permission.
        uuids = [f"uuid-{n}" for n in ("Ali", "Abu", "Siti", fr.UNKNOWN_LABEL)]
        fr.note_feelings_reply([{"student_uuid": u} for u in uuids],
                               {"feelings_allowed": uuids}, time.monotonic())

    def test_empty(self):
        self.assertEqual(fr.engagement_counts([]), (0, 0))

    def test_looking_away_faces_count_toward_total(self):
        # The reported bug: 1 attentive + 2 looking away showed 1/1.
        results = [
            entry("Ali", emotion="Happy", state="attentive"),
            entry("Abu", state="disengaged", looking_away=True),
            entry("Siti", state="disengaged", looking_away=True),
        ]
        self.assertEqual(fr.engagement_counts(results), (1, 3))

    def test_disengaged_emotion_counts_toward_total_only(self):
        results = [entry(emotion="Sad", state="disengaged"),
                   entry(emotion="Neutral", state="attentive")]
        self.assertEqual(fr.engagement_counts(results), (1, 2))

    def test_no_engagement_state_is_left_out(self):
        # Brief head turn / unsure emotion: no state, no server sample.
        results = [entry("Ali"), entry("Abu", emotion=None, state=None),
                   entry("Siti", emotion="Happy", state="attentive")]
        self.assertEqual(fr.engagement_counts(results), (1, 1))

    def test_unknown_faces_are_left_out(self):
        results = [entry(fr.UNKNOWN_LABEL, emotion="Happy", state="attentive"),
                   entry(fr.UNKNOWN_LABEL, state="disengaged"),
                   entry("Ali", state="disengaged", looking_away=True)]
        self.assertEqual(fr.engagement_counts(results), (0, 1))


if __name__ == "__main__":
    unittest.main()
