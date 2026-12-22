"""Unit tests for the guided-enrollment pose module (enroll_pose.py).

Pure landmark geometry: no model, no camera, no enrollment run, no file
access. Run from ai-service/edge with the py launcher:
    py -m pytest tests -q      (or: py -m unittest discover -s tests -q)
"""

import sys
import unittest
from pathlib import Path

import numpy as np

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))

from enroll_pose import (  # noqa: E402
    POSE_ORDER,
    classify_pose,
    measure_pose,
    pose_hint,
)


class FakeFace:
    """Just enough of an InsightFace face for measure_pose: landmarks only."""

    def __init__(self, kps):
        self.kps = None if kps is None else np.asarray(kps, dtype=np.float32)


# Synthetic frontal landmarks in a 640x480 frame, image coordinates with y
# growing downward: eyes on one line, nose tip 57% of the way up the
# mouth-to-eye span (measure_pose's frontal proportion), mouth corners on
# their line. Each test moves the nose to model a turned or nodded head.
EYES = ((200, 200), (280, 200))
MOUTH = ((210, 320), (270, 320))
NOSE_FRONTAL = (240, 252)

FRAME_W, FRAME_H = 640, 480


def face_with_nose(nose_xy):
    kps = [list(EYES[0]), list(EYES[1]), list(nose_xy),
           list(MOUTH[0]), list(MOUTH[1])]
    return FakeFace(kps)


class PoseOrderTests(unittest.TestCase):
    def test_pose_order_is_the_guided_sequence(self):
        self.assertEqual(POSE_ORDER, ['front', 'left', 'right', 'up', 'down'])


class ClassifyPoseTests(unittest.TestCase):
    def test_front_band(self):
        self.assertEqual(classify_pose(0.0, 0.0), 'front')
        self.assertEqual(classify_pose(9.9, 7.9), 'front')

    def test_left_band(self):
        self.assertEqual(classify_pose(12.0, 0.0), 'left')
        self.assertEqual(classify_pose(20.0, 30.0), 'left')
        self.assertEqual(classify_pose(45.0, 0.0), 'left')

    def test_right_band(self):
        self.assertEqual(classify_pose(-12.0, 0.0), 'right')
        self.assertEqual(classify_pose(-30.0, -30.0), 'right')

    def test_up_band(self):
        self.assertEqual(classify_pose(0.0, 8.0), 'up')
        # A clear nod with a small sideways drift is still 'up'.
        self.assertEqual(classify_pose(11.0, 10.0), 'up')

    def test_down_band(self):
        self.assertEqual(classify_pose(0.0, -8.0), 'down')
        self.assertEqual(classify_pose(-11.0, -10.0), 'down')

    def test_between_when_turn_started_but_not_enough(self):
        self.assertEqual(classify_pose(11.0, 0.0), 'between')
        self.assertEqual(classify_pose(-11.0, 0.0), 'between')
        self.assertEqual(classify_pose(10.0, 0.0), 'between')

    def test_between_when_yaw_too_far(self):
        self.assertEqual(classify_pose(46.0, 0.0), 'between')
        self.assertEqual(classify_pose(-50.0, 20.0), 'between')

    def test_none_when_unmeasured(self):
        self.assertIsNone(classify_pose(None, None))


class PoseHintTests(unittest.TestCase):
    def test_empty_when_measured_matches(self):
        for pose in POSE_ORDER:
            self.assertEqual(pose_hint(pose, pose), '')

    def test_no_line_without_a_measured_pose(self):
        for pose in POSE_ORDER:
            self.assertEqual(pose_hint(pose, None), '')
            self.assertEqual(pose_hint(pose, None, yaw=None, pitch=None), '')

    def test_mirror_turned_the_wrong_way(self):
        self.assertEqual(pose_hint('left', 'right'), 'The other way, please')
        self.assertEqual(pose_hint('right', 'left'), 'The other way, please')

    def test_between_not_far_enough(self):
        self.assertEqual(pose_hint('left', 'between', yaw=11.0, pitch=0.0),
                         'Turn a little more')

    def test_between_too_far(self):
        self.assertEqual(pose_hint('left', 'between', yaw=50.0, pitch=0.0),
                         'Too far, come back a little')

    def test_side_pose_asked_but_front_measured(self):
        self.assertEqual(pose_hint('left', 'front'),
                         'Look straight at the camera')
        self.assertEqual(pose_hint('right', 'front'),
                         'Look straight at the camera')

    def test_otherwise_holds_the_catch_all(self):
        self.assertEqual(pose_hint('up', 'front'),
                         'Hold still, look at the camera')
        self.assertEqual(pose_hint('down', 'left'),
                         'Hold still, look at the camera')
        self.assertEqual(pose_hint('front', 'between', yaw=11.0, pitch=0.0),
                         'Look straight at the camera')
        self.assertEqual(pose_hint('up', 'between', yaw=11.0, pitch=0.0),
                         'Hold still, look at the camera')


class MeasurePoseTests(unittest.TestCase):
    def test_frontal_landmarks_read_front(self):
        pose = measure_pose(face_with_nose(NOSE_FRONTAL), FRAME_W, FRAME_H)
        self.assertIsNotNone(pose)
        self.assertLess(abs(pose['yaw']), 1.0)
        self.assertLess(abs(pose['pitch']), 1.0)
        self.assertEqual(classify_pose(pose['yaw'], pose['pitch']), 'front')

    def test_clearly_turned_left_gives_positive_yaw(self):
        # Subject's left is the viewer's right, so the nose moves +x.
        pose = measure_pose(face_with_nose((268, NOSE_FRONTAL[1])),
                            FRAME_W, FRAME_H)
        self.assertGreater(pose['yaw'], 12.0)
        self.assertEqual(classify_pose(pose['yaw'], pose['pitch']), 'left')

    def test_turned_right_gives_negative_yaw(self):
        pose = measure_pose(face_with_nose((212, NOSE_FRONTAL[1])),
                            FRAME_W, FRAME_H)
        self.assertLess(pose['yaw'], -12.0)
        self.assertEqual(classify_pose(pose['yaw'], pose['pitch']), 'right')

    def test_looking_up_gives_positive_pitch(self):
        pose = measure_pose(face_with_nose((NOSE_FRONTAL[0], 222)),
                            FRAME_W, FRAME_H)
        self.assertGreater(pose['pitch'], 20.0)
        self.assertEqual(classify_pose(pose['yaw'], pose['pitch']), 'up')

    def test_looking_down_gives_negative_pitch(self):
        pose = measure_pose(face_with_nose((NOSE_FRONTAL[0], 292)),
                            FRAME_W, FRAME_H)
        self.assertLess(pose['pitch'], -20.0)
        self.assertEqual(classify_pose(pose['yaw'], pose['pitch']), 'down')

    def test_missing_landmarks_are_unmeasurable(self):
        self.assertIsNone(measure_pose(FakeFace(None), FRAME_W, FRAME_H))

    def test_short_landmark_rows_are_unmeasurable(self):
        self.assertIsNone(
            measure_pose(FakeFace([EYES[0], EYES[1], NOSE_FRONTAL]),
                         FRAME_W, FRAME_H))

    def test_tiny_face_is_unmeasurable(self):
        # Eyes a few pixels apart in a 640-wide frame: degenerate guard.
        kps = [[300, 200], [303, 200], [301, 252], list(MOUTH[0]), list(MOUTH[1])]
        self.assertIsNone(measure_pose(FakeFace(kps), FRAME_W, FRAME_H))


if __name__ == '__main__':
    unittest.main()
