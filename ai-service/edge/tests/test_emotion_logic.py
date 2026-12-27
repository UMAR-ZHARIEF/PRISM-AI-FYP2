"""Unit tests for the pure emotion / head-turn / tracking logic in
face_recognition.py (2026-12-04 changes).

No camera, no network, no database, no GPU. Time is always injected as a
plain float, never read from the clock.

Run from ai-service/edge (Windows venv; no pytest installed there):
    venv\\Scripts\\python.exe -m unittest discover -s tests -v
or from WSL:
    venv/Scripts/python.exe -m unittest discover -s tests -v
"""

import collections
import importlib.util
import sys
import types
import unittest
from pathlib import Path

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))  # for `import gpu_check`


def _stub_if_missing(name):
    """Install an empty stand-in module when a heavy dep isn't installed.

    face_recognition.py imports cv2 and requests at module level but the
    functions under test never call them.
    """
    try:
        __import__(name)
    except ImportError:
        sys.modules[name] = types.ModuleType(name)


for _dep in ("cv2", "requests"):
    _stub_if_missing(_dep)

import numpy as np  # noqa: E402  (real numpy is required by head_turn_ratio)

# Load by file path under a unique name so the PyPI `face_recognition`
# package can never shadow the project file.
_spec = importlib.util.spec_from_file_location(
    "prism_face_recognition", EDGE_DIR / "face_recognition.py")
fr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fr)


def kps_with_nose_offset(offset, eye_dist=40.0):
    """5 SCRFD keypoints with the nose `offset` px right of the eye midpoint."""
    lx = 100.0
    rx = lx + eye_dist
    mid = (lx + rx) / 2
    return [[lx, 100], [rx, 100], [mid + offset, 120],
            [lx + 5, 140], [rx - 5, 140]]


# ── Constants the rest of the system depends on ─────────────────────────────

class TestConstants(unittest.TestCase):
    def test_values_match_the_2026_12_04_decisions(self):
        self.assertEqual(fr.HEAD_TURN_MAX, 0.25)
        self.assertEqual(fr.EMOTION_MIN_SCORE, 0.30)
        self.assertEqual(fr.EMOTION_HISTORY, 4)
        self.assertEqual(fr.EMOTION_MIN_VOTES, 2)
        self.assertEqual(fr.LOOK_AWAY_WINDOW, 10.0)
        self.assertEqual(fr.LOOK_AWAY_FRACTION, 0.6)
        self.assertEqual(fr.LOOK_AWAY_MIN_HISTORY, 5.0)
        self.assertEqual(fr.TRACK_IOU_MIN, 0.3)
        self.assertEqual(fr.TRACK_MAX_AGE, 3.0)


# ── head_turn_ratio / is_head_turned ────────────────────────────────────────

class TestHeadTurn(unittest.TestCase):
    def test_frontal_face_ratio_is_zero(self):
        self.assertAlmostEqual(fr.head_turn_ratio(kps_with_nose_offset(0)), 0.0)
        self.assertFalse(fr.is_head_turned(kps_with_nose_offset(0)))

    def test_ratio_is_offset_over_eye_distance(self):
        self.assertAlmostEqual(
            fr.head_turn_ratio(kps_with_nose_offset(8, eye_dist=40)), 0.2)

    def test_direction_does_not_matter(self):
        self.assertAlmostEqual(
            fr.head_turn_ratio(kps_with_nose_offset(-12)),
            fr.head_turn_ratio(kps_with_nose_offset(12)))
        self.assertTrue(fr.is_head_turned(kps_with_nose_offset(-12)))

    def test_threshold_is_strictly_greater_than(self):
        # 10 / 40 = 0.25 exactly: not turned.
        self.assertFalse(fr.is_head_turned(kps_with_nose_offset(10)))
        # 10.4 / 40 = 0.26: turned.
        self.assertTrue(fr.is_head_turned(kps_with_nose_offset(10.4)))

    def test_custom_max_ratio(self):
        kps = kps_with_nose_offset(8)  # ratio 0.2
        self.assertTrue(fr.is_head_turned(kps, max_ratio=0.1))
        self.assertFalse(fr.is_head_turned(kps, max_ratio=0.3))

    def test_eye_order_swapped_still_works(self):
        kps = kps_with_nose_offset(12)
        kps[0], kps[1] = kps[1], kps[0]
        self.assertAlmostEqual(fr.head_turn_ratio(kps), 0.3)

    def test_numpy_input(self):
        kps = np.array(kps_with_nose_offset(12), dtype=np.float32)
        self.assertAlmostEqual(fr.head_turn_ratio(kps), 0.3, places=5)

    def test_missing_keypoints_fail_open(self):
        self.assertIsNone(fr.head_turn_ratio(None))
        self.assertFalse(fr.is_head_turned(None))

    def test_too_few_keypoints_fail_open(self):
        self.assertIsNone(fr.head_turn_ratio([[0, 0], [10, 0]]))
        self.assertFalse(fr.is_head_turned([[0, 0], [10, 0]]))

    def test_degenerate_eye_distance_fails_open(self):
        kps = [[100, 100], [100.5, 100], [140, 120]]  # eyes < 1 px apart
        self.assertIsNone(fr.head_turn_ratio(kps))
        self.assertFalse(fr.is_head_turned(kps))


# ── EMOTION_MIN_SCORE gate (EmotionEngine.classify_face) ────────────────────

class TestClassifyFaceMinScore(unittest.TestCase):
    """classify_face wraps classify_face_detailed; no ONNX session is built."""

    def make_engine(self, detailed_result):
        engine = object.__new__(fr.EmotionEngine)  # skip __init__ (model load)
        engine.classify_face_detailed = lambda crop: detailed_result
        return engine

    def test_below_min_score_is_unsure(self):
        self.assertIsNone(
            self.make_engine(("Sad", 0.9, 0.12)).classify_face(object()))

    def test_just_below_min_score_is_unsure(self):
        self.assertIsNone(
            self.make_engine(("Sad", 0.9, 0.2999)).classify_face(object()))

    def test_exactly_min_score_is_kept(self):
        self.assertEqual(
            self.make_engine(("Happy", 0.7, 0.30)).classify_face(object()),
            ("Happy", 0.7))

    def test_above_min_score_returns_label_and_relative_conf(self):
        self.assertEqual(
            self.make_engine(("Happy", 0.55, 0.81)).classify_face(object()),
            ("Happy", 0.55))

    def test_no_detection_is_none(self):
        self.assertIsNone(self.make_engine(None).classify_face(object()))

    def test_custom_min_score(self):
        engine = self.make_engine(("Happy", 0.5, 0.4))
        self.assertIsNone(engine.classify_face(object(), min_score=0.5))
        self.assertEqual(engine.classify_face(object(), min_score=0.1),
                         ("Happy", 0.5))

    def test_default_follows_the_engine_min_score(self):
        engine = self.make_engine(("happy", 0.5, 0.6))
        engine.min_score = 0.70  # what __init__ sets for the 4-class model
        self.assertIsNone(engine.classify_face(object()))
        engine.min_score = 0.30
        self.assertEqual(engine.classify_face(object()), ("happy", 0.5))


# ── Per-model settings (emotion_settings_for) ──────────────────────────────

class TestEmotionSettingsFor(unittest.TestCase):
    def test_ten_class_model_keeps_the_old_values(self):
        self.assertEqual(fr.emotion_settings_for(fr.FALLBACK_EMOTION_CLASSES),
                         (0.30, 2))

    def test_four_class_model_gets_its_own_values(self):
        self.assertEqual(
            fr.emotion_settings_for(["focused", "happy", "upset", "worried"]),
            (0.70, 3))

    def test_case_and_order_do_not_matter(self):
        self.assertEqual(
            fr.emotion_settings_for(["Worried", "UPSET", "Happy", "Focused"]),
            (0.70, 3))

    def test_partial_overlap_is_not_the_four_class_model(self):
        self.assertEqual(fr.emotion_settings_for(["focused", "happy", "upset"]),
                         (0.30, 2))


@unittest.skipUnless((EDGE_DIR / "emotion_4class_v1.onnx").exists()
                     and importlib.util.find_spec("onnxruntime"),
                     "model files or onnxruntime not available")
class TestEngineLoadsPerModelSettings(unittest.TestCase):
    def test_4class_model_file(self):
        cpu = ["CPUExecutionProvider"]
        new = fr.EmotionEngine(EDGE_DIR / "emotion_4class_v1.onnx", cpu)
        self.assertEqual((new.min_score, new.min_votes), (0.70, 3))


# ── smooth_emotion ─────────────────────────────────────────────────────────

class TestSmoothEmotion(unittest.TestCase):
    def test_empty_history(self):
        self.assertIsNone(fr.smooth_emotion([]))

    def test_all_unsure(self):
        self.assertIsNone(fr.smooth_emotion([None, None, None, None]))

    def test_single_reading_is_not_enough(self):
        self.assertIsNone(fr.smooth_emotion([("Happy", 0.9)]))

    def test_two_matching_readings_are_enough(self):
        label, conf = fr.smooth_emotion([("Happy", 0.8), ("Happy", 0.6)])
        self.assertEqual(label, "Happy")
        self.assertAlmostEqual(conf, 0.7)

    def test_majority_wins_and_conf_is_mean_of_winner_only(self):
        label, conf = fr.smooth_emotion(
            [("Sad", 0.9), ("Happy", 0.5), ("Happy", 0.7), ("Happy", 0.6)])
        self.assertEqual(label, "Happy")
        self.assertAlmostEqual(conf, 0.6)

    def test_single_bad_frame_cannot_flip(self):
        label, _ = fr.smooth_emotion(
            [("Happy", 0.8), ("Happy", 0.8), ("Happy", 0.8), ("Sad", 0.99)])
        self.assertEqual(label, "Happy")

    def test_unsure_readings_are_ignored_in_voting(self):
        label, conf = fr.smooth_emotion(
            [None, ("Happy", 0.4), None, ("Happy", 0.6)])
        self.assertEqual(label, "Happy")
        self.assertAlmostEqual(conf, 0.5)

    def test_all_different_labels_gives_none(self):
        self.assertIsNone(fr.smooth_emotion(
            [("Happy", 0.9), ("Sad", 0.9), ("Angry", 0.9), ("neutral", 0.9)]))

    def test_unsure_runs_push_an_old_label_out_of_the_deque(self):
        hist = collections.deque(maxlen=fr.EMOTION_HISTORY)
        for r in [("Happy", 0.8), ("Happy", 0.8), None, None]:
            hist.append(r)
        self.assertEqual(fr.smooth_emotion(hist)[0], "Happy")
        hist.append(None)  # oldest Happy drops out -> only 1 vote left
        self.assertIsNone(fr.smooth_emotion(hist))

    def test_tie_goes_to_the_label_seen_first(self):
        # Documents current behaviour: Counter.most_common keeps insertion
        # order on ties, so in a 2-2 split the OLDER label is shown.
        label, _ = fr.smooth_emotion(
            [("Sad", 0.9), ("Sad", 0.9), ("Happy", 0.9), ("Happy", 0.9)])
        self.assertEqual(label, "Sad")

    def test_custom_min_votes(self):
        self.assertEqual(fr.smooth_emotion([("Happy", 0.9)], min_votes=1)[0],
                         "Happy")
        self.assertIsNone(fr.smooth_emotion(
            [("Happy", 0.9), ("Happy", 0.9)], min_votes=3))

    def test_returns_plain_float(self):
        _, conf = fr.smooth_emotion(
            [("Happy", np.float32(0.5)), ("Happy", np.float32(0.5))])
        self.assertIs(type(conf), float)


# ── is_looking_away ────────────────────────────────────────────────────────

def samples(start, end, step, turned_fn):
    """(t, turned) pairs from start to end inclusive, every `step` seconds."""
    out, t = [], start
    while t <= end + 1e-9:
        out.append((t, bool(turned_fn(t))))
        t += step
    return out


class TestIsLookingAway(unittest.TestCase):
    def test_empty_history(self):
        self.assertFalse(fr.is_looking_away([], now=100.0))

    def test_always_turned_with_enough_history(self):
        s = samples(0, 10, 0.5, lambda t: True)
        self.assertTrue(fr.is_looking_away(s, now=10.0))

    def test_always_turned_but_track_too_young(self):
        s = samples(0, 4.5, 0.5, lambda t: True)
        self.assertFalse(fr.is_looking_away(s, now=4.5))

    def test_min_history_boundary_is_inclusive(self):
        s = samples(0, 5.0, 0.5, lambda t: True)
        self.assertTrue(fr.is_looking_away(s, now=5.0))
        self.assertFalse(fr.is_looking_away(s[:-1], now=4.99))

    def test_never_turned(self):
        s = samples(0, 10, 0.5, lambda t: False)
        self.assertFalse(fr.is_looking_away(s, now=10.0))

    def test_exactly_sixty_percent_is_not_away(self):
        # 10 samples, 6 turned -> 0.6, rule is strictly "more than 60 %".
        s = [(float(i), i < 6) for i in range(10)]
        self.assertFalse(fr.is_looking_away(s, now=9.0))

    def test_seventy_percent_is_away(self):
        s = [(float(i), i < 7) for i in range(10)]
        self.assertTrue(fr.is_looking_away(s, now=9.0))

    def test_brief_turn_is_ignored(self):
        # 2 s turned out of ~10 s.
        s = samples(0, 10, 0.5, lambda t: 4 <= t < 6)
        self.assertFalse(fr.is_looking_away(s, now=10.0))

    def test_samples_older_than_window_are_ignored(self):
        # Turned for 0..10 s, then facing forward 10.5..20 s. At now=20 the
        # old turned samples (older than 10 s) no longer count.
        s = samples(0, 10, 0.5, lambda t: True) + \
            samples(10.5, 20, 0.5, lambda t: False)
        self.assertFalse(fr.is_looking_away(s, now=20.0))
        self.assertTrue(fr.is_looking_away(s[:21], now=10.0))

    def test_old_unpruned_samples_still_count_as_history_age(self):
        # Only one sample inside the window but the track is old: judged.
        s = [(0.0, False), (19.0, True)]
        self.assertTrue(fr.is_looking_away(s, now=20.0))

    def test_all_samples_outside_window(self):
        self.assertFalse(fr.is_looking_away([(0.0, True)], now=50.0))

    def test_works_on_a_deque(self):
        d = collections.deque(samples(0, 10, 1, lambda t: True))
        self.assertTrue(fr.is_looking_away(d, now=10.0))


# ── bbox_iou ───────────────────────────────────────────────────────────────

class TestBboxIou(unittest.TestCase):
    def test_identical(self):
        self.assertAlmostEqual(fr.bbox_iou([0, 0, 10, 10], [0, 0, 10, 10]), 1.0)

    def test_disjoint(self):
        self.assertEqual(fr.bbox_iou([0, 0, 10, 10], [20, 20, 30, 30]), 0.0)

    def test_touching_edges(self):
        self.assertEqual(fr.bbox_iou([0, 0, 10, 10], [10, 0, 20, 10]), 0.0)

    def test_half_overlap(self):
        # inter 50, union 150
        self.assertAlmostEqual(
            fr.bbox_iou([0, 0, 10, 10], [5, 0, 15, 10]), 1 / 3)

    def test_contained(self):
        self.assertAlmostEqual(
            fr.bbox_iou([0, 0, 10, 10], [0, 0, 5, 10]), 0.5)

    def test_symmetric(self):
        a, b = [0, 0, 10, 10], [3, 4, 12, 15]
        self.assertAlmostEqual(fr.bbox_iou(a, b), fr.bbox_iou(b, a))

    def test_numpy_float32_boxes(self):
        a = np.array([0, 0, 10, 10], dtype=np.float32)
        b = np.array([5, 0, 15, 10], dtype=np.float32)
        iou = fr.bbox_iou(a, b)
        self.assertIs(type(iou), float)
        self.assertAlmostEqual(iou, 1 / 3, places=5)


# ── FaceTracker ────────────────────────────────────────────────────────────

def box(x, y=0, w=100, h=100):
    return np.array([x, y, x + w, y + h], dtype=np.float32)


class TestFaceTracker(unittest.TestCase):
    def test_new_face_gets_a_fresh_track(self):
        t = fr.FaceTracker()
        (tr,) = t.assign([box(0)], now=0.0)
        self.assertEqual(len(t.tracks), 1)
        self.assertEqual(len(tr["emotions"]), 0)
        self.assertEqual(tr["emotions"].maxlen, fr.EMOTION_HISTORY)
        self.assertEqual(len(tr["turns"]), 0)
        self.assertEqual(tr["last_seen"], 0.0)

    def test_slightly_moved_face_keeps_its_track(self):
        t = fr.FaceTracker()
        (a,) = t.assign([box(0)], now=0.0)
        a["emotions"].append(("Happy", 0.9))
        (b,) = t.assign([box(10)], now=1.0)  # IoU ~0.82
        self.assertIs(a, b)
        self.assertEqual(list(b["emotions"]), [("Happy", 0.9)])
        self.assertEqual(len(t.tracks), 1)
        self.assertEqual(b["last_seen"], 1.0)

    def test_far_moved_face_gets_new_track(self):
        t = fr.FaceTracker()
        (a,) = t.assign([box(0)], now=0.0)
        (b,) = t.assign([box(80)], now=1.0)  # IoU 20/180 ~0.11
        self.assertIsNot(a, b)
        self.assertEqual(len(t.tracks), 2)  # old one kept until it ages out

    def test_iou_exactly_at_min_matches(self):
        # [0,0,3,10] inside [0,0,10,10]: inter 30 / union 100 = 0.3 exactly.
        big = np.array([0, 0, 10, 10], dtype=np.float64)
        small = np.array([0, 0, 3, 10], dtype=np.float64)
        self.assertEqual(fr.bbox_iou(big, small), fr.TRACK_IOU_MIN)
        t = fr.FaceTracker()
        (a,) = t.assign([big], now=0.0)
        (b,) = t.assign([small], now=0.5)
        self.assertIs(a, b)  # rule is IoU >= TRACK_IOU_MIN

    def test_iou_just_below_min_starts_new_track(self):
        big = np.array([0, 0, 10, 10], dtype=np.float64)
        small = np.array([0, 0, 2.9, 10], dtype=np.float64)  # IoU 0.29
        t = fr.FaceTracker()
        (a,) = t.assign([big], now=0.0)
        (b,) = t.assign([small], now=0.5)
        self.assertIsNot(a, b)

    def test_two_faces_keep_their_own_tracks_when_order_swaps(self):
        t = fr.FaceTracker()
        left, right = t.assign([box(0), box(500)], now=0.0)
        left["emotions"].append(("Happy", 0.9))
        right["emotions"].append(("Sad", 0.9))
        # Detector returns them in the opposite order and slightly moved.
        r2, l2 = t.assign([box(505), box(5)], now=1.0)
        self.assertIs(r2, right)
        self.assertIs(l2, left)

    def test_one_track_is_never_given_to_two_boxes(self):
        t = fr.FaceTracker()
        (a,) = t.assign([box(0)], now=0.0)
        # Two new boxes both overlap the single old track.
        b1, b2 = t.assign([box(5), box(10)], now=1.0)
        self.assertIs(b1, a)
        self.assertIsNot(b2, a)
        self.assertEqual(len(t.tracks), 2)

    def test_unseen_track_survives_up_to_max_age(self):
        t = fr.FaceTracker()
        (a,) = t.assign([box(0)], now=0.0)
        t.assign([], now=fr.TRACK_MAX_AGE)  # exactly 3 s: kept
        self.assertEqual(len(t.tracks), 1)
        (b,) = t.assign([box(0)], now=fr.TRACK_MAX_AGE)
        self.assertIs(a, b)

    def test_unseen_track_is_dropped_after_max_age(self):
        t = fr.FaceTracker()
        (a,) = t.assign([box(0)], now=0.0)
        t.assign([], now=fr.TRACK_MAX_AGE + 0.1)
        self.assertEqual(len(t.tracks), 0)
        (b,) = t.assign([box(0)], now=4.0)
        self.assertIsNot(a, b)

    def test_track_ids_are_not_reused(self):
        t = fr.FaceTracker()
        t.assign([box(0)], now=0.0)
        t.assign([], now=10.0)
        t.assign([box(0)], now=11.0)
        self.assertEqual(list(t.tracks.keys()), [1])

    def test_note_turn_appends_and_prunes_to_window(self):
        t = fr.FaceTracker()
        (tr,) = t.assign([box(0)], now=0.0)
        for ts in range(0, 13):
            fr.FaceTracker.note_turn(tr, ts % 2 == 0, float(ts))
        times = [ts for ts, _ in tr["turns"]]
        # At now=12 everything older than 10 s (0, 1) is gone; 2 stays (==10).
        self.assertEqual(times[0], 2.0)
        self.assertEqual(times[-1], 12.0)
        self.assertTrue(all(isinstance(v, bool) for _, v in tr["turns"]))

    def test_note_turn_coerces_numpy_bool(self):
        t = fr.FaceTracker()
        (tr,) = t.assign([box(0)], now=0.0)
        fr.FaceTracker.note_turn(tr, np.bool_(True), 0.0)
        self.assertIs(tr["turns"][0][1], True)


# ── End-to-end over the helpers (what ai_worker_loop does per face) ─────────

class TestLookingAwayThroughTracker(unittest.TestCase):
    """Drive tracker + note_turn + is_looking_away with fake time (5 Hz)."""

    def run_cycles(self, turned_fn, until, step=0.2):
        t = fr.FaceTracker()
        flags, now = [], 0.0
        while now <= until + 1e-9:
            (tr,) = t.assign([box(0)], now)
            fr.FaceTracker.note_turn(tr, turned_fn(now), now)
            flags.append((round(now, 1), fr.is_looking_away(tr["turns"], now)))
            now += step
        return flags

    def test_student_turned_from_the_start_flagged_after_min_history(self):
        flags = self.run_cycles(lambda t: True, until=8.0)
        first = next(ts for ts, away in flags if away)
        self.assertAlmostEqual(first, fr.LOOK_AWAY_MIN_HISTORY, places=1)

    def test_brief_turn_never_flagged(self):
        flags = self.run_cycles(lambda t: 6.0 <= t < 9.0, until=20.0)
        self.assertFalse(any(away for _, away in flags))

    def test_flag_clears_after_turning_back(self):
        flags = dict(self.run_cycles(lambda t: t < 12.0, until=25.0))
        self.assertTrue(flags[11.0])
        self.assertFalse(flags[25.0])


# ── engagement_state_for (what NOT FOCUSED / labels map to) ─────────────────

class TestEngagementStateFor(unittest.TestCase):
    def test_mapping(self):
        self.assertEqual(fr.engagement_state_for("Happy"), "attentive")
        self.assertEqual(fr.engagement_state_for("neutral"), "attentive")
        self.assertEqual(fr.engagement_state_for(" SAD "), "disengaged")
        self.assertIsNone(fr.engagement_state_for(None))
        self.assertIsNone(fr.engagement_state_for("Bored"))

    def test_four_class_model_labels(self):
        self.assertEqual(fr.engagement_state_for("focused"), "attentive")
        self.assertEqual(fr.engagement_state_for("happy"), "attentive")
        self.assertEqual(fr.engagement_state_for("upset"), "disengaged")
        self.assertEqual(fr.engagement_state_for("worried"), "disengaged")

    def test_both_models_labels_are_valid(self):
        old = {c.lower() for c in fr.FALLBACK_EMOTION_CLASSES}
        new = {"focused", "happy", "upset", "worried"}
        self.assertEqual(fr.VALID_EMOTION_LABELS, old | new)


# ── payload_row (what goes to POST /api/attendance per recognized face) ─────

def face_entry(**over):
    e = {"name": "Ali (1A)", "bbox": [0, 0, 10, 10], "similarity": 0.81234,
         "student_uuid": "uuid-1", "det_score": 0.9, "head_turned": False,
         "emotion": None, "engagement_state": None,
         "emotion_confidence": None, "emotion_unsure": False,
         "looking_away": False}
    e.update(over)
    return e


class TestPayloadRow(unittest.TestCase):
    def test_measured_emotion_is_sent(self):
        row = fr.payload_row(face_entry(emotion="Happy",
                                        emotion_confidence=0.912345,
                                        engagement_state="attentive"))
        self.assertEqual(row["emotion"], "Happy")
        self.assertEqual(row["emotion_confidence"], 0.9123)
        self.assertEqual(row["engagement_state"], "attentive")
        self.assertEqual(row["student_name"], "Ali")
        self.assertEqual(row["student_class"], "1A")
        self.assertEqual(row["student_uuid"], "uuid-1")
        self.assertEqual(row["similarity_score"], 0.8123)
        self.assertEqual(row["status"], "Present")

    def test_looking_away_sends_disengaged_without_an_emotion(self):
        row = fr.payload_row(face_entry(looking_away=True,
                                        engagement_state="disengaged"))
        self.assertEqual(row["engagement_state"], "disengaged")
        self.assertIsNone(row["emotion"])
        self.assertIsNone(row["emotion_confidence"])

    def test_looking_away_never_carries_a_stale_emotion(self):
        # Even if an emotion field were somehow set, a looking-away reading
        # must not report it as measured.
        row = fr.payload_row(face_entry(looking_away=True, emotion="Sad",
                                        emotion_confidence=0.7,
                                        engagement_state="disengaged"))
        self.assertIsNone(row["emotion"])
        self.assertIsNone(row["emotion_confidence"])
        self.assertEqual(row["engagement_state"], "disengaged")

    def test_no_emotion_attached_sends_nulls(self):
        row = fr.payload_row(face_entry())
        self.assertIsNone(row["emotion"])
        self.assertIsNone(row["engagement_state"])
        self.assertIsNone(row["emotion_confidence"])

    def test_track_no_longer_stores_a_fallback_emotion(self):
        t = fr.FaceTracker()
        (tr,) = t.assign([box(0)], now=0.0)
        self.assertNotIn("last_emotion", tr)


# ── build_absent_rows (synthetic 'no_face' rows after 60 s out of view) ─────

class TestBuildAbsentRows(unittest.TestCase):
    def absent_row(self, last_emotion):
        seen = {"uuid-1": {"last_seen_monotonic": 0.0, "student_name": "Ali",
                           "last_class": "1A", "last_emotion": last_emotion,
                           "student_uuid": "uuid-1"}}
        (row,) = fr.build_absent_rows(
            seen, now_monotonic=fr.ABSENCE_SYNTHETIC_THRESHOLD)
        self.assertEqual(row["engagement_state"], "no_face")
        self.assertIs(row["engagement_only"], True)
        self.assertIsNone(row["emotion_confidence"])
        return row

    def test_no_known_emotion_sends_none(self):
        self.assertIsNone(self.absent_row(None)["emotion"])

    def test_unknown_label_sends_none(self):
        self.assertIsNone(self.absent_row("Bored")["emotion"])

    def test_last_known_emotion_is_kept(self):
        self.assertEqual(self.absent_row("focused")["emotion"], "focused")


if __name__ == "__main__":
    unittest.main()


class TestDefaultModel(unittest.TestCase):
    def test_default_is_the_4class_model(self):
        self.assertEqual(fr.EMOTION_MODEL_PATH.name, "emotion_4class_v1.onnx")
        self.assertTrue(fr.EMOTION_MODEL_PATH.exists())
