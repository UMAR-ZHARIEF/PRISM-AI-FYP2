"""Unit tests for the parental-permission rule on the live picture: feeling
and attention are drawn, counted and logged only for faces the server has
recently confirmed in "feelings_allowed".

No camera, no network, no database, no GPU.

Run from ai-service/edge:
    venv/Scripts/python.exe -m unittest discover -s tests -v
"""

import contextlib
import importlib.util
import io
import sys
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))

# Load by file path under a unique name so the PyPI `face_recognition`
# package can never shadow the project file.
_spec = importlib.util.spec_from_file_location(
    "prism_face_recognition_feelings", EDGE_DIR / "face_recognition.py")
fr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fr)

GRAY = fr.COLORS["unknown_emotion"]
GREEN = fr.COLORS["attentive"]
RED = fr.COLORS["disengaged"]
PLAIN = "Sim: 0.80 | Det: 0.90"


def face(name="Ali (1A)", student_uuid="u-ali", **fields):
    entry = {"name": name, "student_uuid": student_uuid,
             "bbox": [100, 100, 200, 200], "similarity": 0.8, "det_score": 0.9,
             "head_turned": False, "emotion": "happy",
             "engagement_state": "attentive", "emotion_confidence": 0.7,
             "emotion_unsure": False, "looking_away": False}
    entry.update(fields)
    return entry


class PermissionTestCase(unittest.TestCase):
    def setUp(self):
        fr._feelings_permission.clear()
        self.now = 1000.0
        patcher = mock.patch.object(fr.time, "monotonic", lambda: self.now)
        patcher.start()
        self.addCleanup(patcher.stop)

    def post(self, reply=None, sent=("u-ali",), status=200, error=None):
        """One send_to_dashboard call against a fake server."""
        response = mock.Mock(status_code=status)
        if isinstance(reply, Exception):
            response.json.side_effect = reply
        else:
            response.json.return_value = reply
        with mock.patch.object(fr.requests, "post", return_value=response,
                               side_effect=error), \
                contextlib.redirect_stdout(io.StringIO()):
            fr.send_to_dashboard([{"student_uuid": u} for u in sent])

    def allow(self, *uuids):
        self.post({"feelings_allowed": list(uuids)}, sent=uuids)

    def draw(self, entry):
        """(texts passed to putText, colours used by the boxes and score line)."""
        frame = np.zeros((400, 600, 3), np.uint8)
        with mock.patch.object(fr.cv2, "putText") as text, \
                mock.patch.object(fr.cv2, "rectangle") as box:
            fr.draw_face_result(frame, entry)
        colours = {c.args[3] for c in box.call_args_list}
        colours.add(text.call_args_list[1].args[5])
        return [c.args[1] for c in text.call_args_list], colours

    def assert_shown(self, entry=None):
        self.assertEqual(self.draw(entry or face()),
                         (["Ali (1A)", PLAIN + " | happy (0.70)"], {GREEN}))

    def assert_hidden(self, entry=None):
        entry = entry or face()
        self.assertEqual(self.draw(entry), ([entry["name"], PLAIN], {GRAY}))
        self.assertEqual(fr.engagement_counts([entry]), (0, 0))


class TestPermissionRecord(PermissionTestCase):
    def test_never_confirmed(self):
        self.assert_hidden()

    def test_allowed(self):
        self.allow("u-ali")
        self.assert_shown()

    def test_not_listed(self):
        self.post({"feelings_allowed": ["u-abu"]}, sent=("u-ali", "u-abu"))
        self.assert_hidden()

    def test_listed_but_not_sent(self):
        self.post({"feelings_allowed": ["u-ali"]}, sent=("u-abu",))
        self.assert_hidden()

    def test_revoked_on_the_next_reply(self):
        self.allow("u-ali")
        self.now += 10
        self.post({"feelings_allowed": []})
        self.assert_hidden()

    def test_not_sent_this_time_keeps_permission_until_expiry(self):
        self.allow("u-ali")
        self.now += 10
        self.post({"feelings_allowed": ["u-abu"]}, sent=("u-abu",))
        self.assert_shown()

    def test_expired(self):
        self.allow("u-ali")
        entry = face()  # the same cached entry: no new recognition needed
        self.now += fr.FEELINGS_PERMISSION_TTL - 0.1
        self.assert_shown(entry)
        self.now += 0.1
        self.assert_hidden(entry)

    def test_failed_post_never_grants_or_extends(self):
        failures = [
            {"status": 500, "reply": {"feelings_allowed": ["u-ali"]}},
            {"error": fr.requests.exceptions.ConnectionError()},
            {"error": fr.requests.exceptions.Timeout()},
        ]
        for failure in failures:
            with self.subTest(failure=failure):
                fr._feelings_permission.clear()
                self.post(**failure)
                self.assert_hidden()
                self.allow("u-ali")
                self.now += 20
                self.post(**failure)
                self.assert_shown()
                self.now += 10
                self.assert_hidden()

    def test_missing_or_malformed_field_revokes(self):
        replies = [{}, {"totalPresent": 3}, None, [], "u-ali", ValueError("not json"),
                   {"feelings_allowed": None}, {"feelings_allowed": "u-ali"},
                   {"feelings_allowed": True}, {"feelings_allowed": {"u-ali": True}},
                   {"feelings_allowed": [["u-ali"], {"id": "u-ali"}, None, 1]}]
        for reply in replies:
            with self.subTest(reply=reply):
                self.allow("u-ali")
                self.assert_shown()
                self.post(reply)
                self.assert_hidden()

    def test_late_reply_cannot_overrule_a_newer_one(self):
        rows = [{"student_uuid": "u-ali"}]
        fr.note_feelings_reply(rows, {"feelings_allowed": []}, 999.0)
        fr.note_feelings_reply(rows, {"feelings_allowed": ["u-ali"]}, 990.0)
        self.assert_hidden()

    def test_time_counts_from_the_start_of_the_post(self):
        def slow_post(*args, **kwargs):
            self.now += 4
            return mock.Mock(status_code=200, json=lambda: {"feelings_allowed": ["u-ali"]})
        with mock.patch.object(fr.requests, "post", slow_post), \
                contextlib.redirect_stdout(io.StringIO()):
            fr.send_to_dashboard([{"student_uuid": "u-ali"}])
        self.assertEqual(fr._feelings_permission["u-ali"], (1000.0, True))

    def test_lock_is_free_during_the_post(self):
        def post(*args, **kwargs):
            self.assertFalse(fr._feelings_lock.locked())
            return mock.Mock(status_code=500)
        with mock.patch.object(fr.requests, "post", side_effect=post) as posted, \
                contextlib.redirect_stdout(io.StringIO()):
            fr.send_to_dashboard([{"student_uuid": "u-ali"}])
        posted.assert_called_once()


class TestDrawing(PermissionTestCase):
    STATES = [
        ({"emotion": "upset", "engagement_state": "disengaged"},
         " | upset (0.70)", RED),
        ({"emotion": None, "engagement_state": "disengaged", "looking_away": True,
          "head_turned": True}, " | NOT FOCUSED: looking away", RED),
        ({"emotion": None, "engagement_state": None, "head_turned": True},
         " | Head turned", GRAY),
        ({"emotion": None, "engagement_state": None, "emotion_unsure": True},
         " | Unsure", GRAY),
    ]

    def test_every_state_with_permission(self):
        self.allow("u-ali")
        for fields, suffix, colour in self.STATES:
            with self.subTest(suffix=suffix):
                self.assertEqual(self.draw(face(**fields)),
                                 (["Ali (1A)", PLAIN + suffix], {colour}))

    def test_every_state_without_permission(self):
        for fields, suffix, _colour in self.STATES:
            with self.subTest(suffix=suffix):
                self.assert_hidden(face(**fields))

    def test_face_without_uuid(self):
        self.post({"feelings_allowed": [None, ""]}, sent=(None, ""))
        self.assert_hidden(face(student_uuid=None))
        self.assert_hidden(face(student_uuid=""))

    def test_unknown_face(self):
        self.allow("u-ali")
        for fields, _suffix, _colour in self.STATES:
            self.assert_hidden(face(fr.UNKNOWN_LABEL, None, **fields))
        self.assert_hidden(face(fr.UNKNOWN_LABEL, "u-ali"))

    def test_banner_counts_only_permitted_faces(self):
        self.allow("u-ali", "u-abu")
        faces = [face(), face("Abu (1A)", "u-abu", engagement_state="disengaged"),
                 face("Siti (1A)", "u-siti"), face("Mei (1A)", None),
                 face(fr.UNKNOWN_LABEL, None)]
        self.assertEqual(fr.engagement_counts(faces), (1, 2))


class TestLoops(PermissionTestCase):
    def run_loop(self, on_wait=lambda n: None, frames=3, send_interval=1e9):
        """run_display_loop on fake frames; returns the texts drawn per frame."""
        state = {"seq": 0}

        def latest():
            state["seq"] += 1
            return np.zeros((400, 600, 3), np.uint8), 1.0, state["seq"]

        def wait_key(_ms):
            on_wait(state["seq"])
            return ord("q") if state["seq"] >= frames else 255

        with mock.patch.object(fr, "SEND_INTERVAL", send_interval), \
                mock.patch.object(fr.cv2, "imshow") as window, \
                mock.patch.object(fr.cv2, "waitKey", wait_key), \
                mock.patch.object(fr.cv2, "putText") as text, \
                contextlib.redirect_stdout(io.StringIO()):
            fr.run_display_loop(None, mock.Mock(latest=latest), None, 0,
                                types.SimpleNamespace(debug=True, tiled=False), [None])
        self.assertEqual(window.call_count, frames)
        texts = [c.args[1] for c in text.call_args_list]
        per_frame = len(texts) // frames
        return [texts[i:i + per_frame] for i in range(0, len(texts), per_frame)]

    def cache(self, *entries):
        fr.annotation_cache[:] = entries
        self.addCleanup(fr.annotation_cache.clear)

    def test_display_loop_hides_expired_feeling_without_new_recognition(self):
        self.allow("u-ali")
        self.cache(face())

        def expire(n):
            if n == 1:
                self.now += fr.FEELINGS_PERMISSION_TTL
        first, second, _third = self.run_loop(expire)
        self.assertIn("happy", first[1])
        self.assertIn("Engaged: 1/1", first[2])
        self.assertEqual(second[1], PLAIN)
        self.assertIn("Engaged: 0/0", second[2])

    def test_display_loop_does_not_wait_for_a_hanging_post(self):
        self.cache(face())
        release, sent = threading.Event(), []

        def hang(rows):
            sent.append(rows)
            release.wait(10)
        self.addCleanup(release.set)
        with mock.patch.object(fr, "send_to_dashboard", hang):
            self.run_loop(frames=5, send_interval=0)  # returns while it hangs
        self.assertFalse(release.is_set())
        self.assertEqual(len(sent), 1)  # one post at a time
        self.assertEqual(sent[0][0]["emotion"], "happy")  # payload unchanged

    def test_display_loop_drops_the_previous_runs_picture(self):
        fr._latest_jpeg = b"old"
        with mock.patch.object(fr.cv2, "imencode", side_effect=RuntimeError):
            self.run_loop(frames=1)
        self.assertIsNone(fr._latest_jpeg)

    def ai_log(self):
        """The [AI] console line of one ai_worker_loop pass."""
        stop = threading.Event()
        detected = types.SimpleNamespace(det_score=0.9, bbox=np.array([1, 1, 9, 9]),
                                         kps=None, embedding=None)
        engine = mock.Mock(min_score=0.3, min_votes=1)
        engine.classify_face_detailed.return_value = ("upset", 0.7, 0.9)
        out = io.StringIO()

        def detect(*args, **kwargs):
            stop.set()
            return [detected]
        with mock.patch.object(fr, "DETECT_EVERY_N", 1), \
                mock.patch.object(fr, "latest_frame", np.full((20, 20, 3), 99, np.uint8)), \
                mock.patch.object(fr, "detect_faces", detect), \
                mock.patch.object(fr, "match_face", return_value=("Ali (1A)", 0.8, "u-ali")), \
                contextlib.redirect_stdout(out):
            fr.ai_worker_loop([None], engine, [([], [], [])], 0.4, stop)
        self.addCleanup(fr.annotation_cache.clear)
        self.addCleanup(fr._last_seen_map.clear)
        self.assertEqual(fr.annotation_cache[0]["emotion"], "upset")
        return out.getvalue()

    def test_console_log_follows_the_same_rule(self):
        self.assertIn("Emotions: []", self.ai_log())
        self.allow("u-ali")
        self.assertIn("Emotions: ['upset']", self.ai_log())


if __name__ == "__main__":
    unittest.main()
