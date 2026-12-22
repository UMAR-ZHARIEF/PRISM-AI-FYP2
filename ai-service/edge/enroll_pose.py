"""
Head-pose estimation and guided-pose classification for enrollment.

Pure functions over the 5 SCRFD keypoints (left eye, right eye, nose,
left mouth corner, right mouth corner). numpy + math only: no model, no
camera, no I/O, so the unit tests (tests/test_enroll_pose.py) exercise
this module without loading anything.

Consumers:
  enroll_server.py    measure_pose + classify_pose + pose_hint per frame,
                      POSE_ORDER as the guided capture order
  face_recognition.py POSE_ORDER when it expands stored pose prints into
                      one embedding list entry per pose
"""

import math

import numpy as np

# One capture is banked per pose, in this order: the session walks the
# pupil through a frontal print first, then each turn. The required
# capture count (5) and the web side's pose dot row both follow this list.
POSE_ORDER = ['front', 'left', 'right', 'up', 'down']

# Left and right are mirror poses: asked 'left' but measured 'right' (or
# the reverse) means the pupil turned the right amount the wrong way.
MIRROR_POSES = {'left': 'right', 'right': 'left'}

# Tunable pose bands, in degrees, applied to measure_pose's estimate.
# The exact degrees matter less than monotonicity: tune these after a live
# measurement round if the bands feel tight or loose, then re-run
# tests/test_enroll_pose.py.
YAW_FRONT_MAX = 10.0   # |yaw| below this (with |pitch| < PITCH_FRONT_MAX) reads 'front'
PITCH_FRONT_MAX = 8.0
YAW_SIDE_MIN = 12.0    # yaw from here up to YAW_TOO_FAR reads 'left', below -that 'right'
PITCH_SIDE_MIN = 8.0   # |pitch| from here up (with |yaw| < YAW_SIDE_MIN) reads 'up'/'down'
YAW_TOO_FAR = 45.0     # yawed past this the print is unusable: 'between', come back a little

# Plain-geometry calibration constants (derivation in measure_pose):
# YAW_NOSE_PROTRUSION: the nose tip protrudes from the eye plane by about
#   one eye-to-eye distance (plain proportions), in those same units.
YAW_NOSE_PROTRUSION = 1.0
# PITCH_NOSE_FRACTION: in a frontal face the nose tip sits about 57% of
#   the way up the mouth-to-eye span (eyes at +0.35, mouth at -0.35, nose
#   tip at +0.05 around the face centre).
PITCH_NOSE_FRACTION = 0.57
# PITCH_NOSE_PROTRUSION: the same nose protrusion (0.2) in units of the
#   full eye-to-mouth span (0.7), i.e. 0.29.
PITCH_NOSE_PROTRUSION = 0.29


def measure_pose(face, frame_width, frame_height):
    """Estimate one detected face's head pose from its 5 keypoints.

    face: an InsightFace face object; needs .kps (left eye, right eye,
        nose, left mouth corner, right mouth corner, in frame pixels).
    frame_width / frame_height: pixel size of the frame the landmarks
        came from. Only the width is used, by the degenerate-face guard.
    Returns {'yaw': degrees, 'pitch': degrees}, or None when the
    landmarks are missing or too degenerate to trust.

    Sign convention: yaw is positive when the subject has turned to
    THEIR left, which on the camera's mirror view moves the nose toward
    the viewer's right. pitch is positive when looking up.

    Plain-geometry model (constants above):
      Yaw: the protruding nose tip projects sideways as sin(t) under a
        yaw t while the eye distance foreshortens as cos(t), so
        (nose_x - eye_mid_x) / eye_dist reads
        YAW_NOSE_PROTRUSION * tan(t); atan recovers t.
      Pitch: the nose tip's height between the mouth line and the eye
        line reads PITCH_NOSE_FRACTION + PITCH_NOSE_PROTRUSION * tan(t)
        (pitching up pushes the protruding nose toward the eye line,
        pitching down toward the mouth line); inverting gives t.
    The estimate only needs to be monotonic and consistent frame to
    frame; the classification bands above are tuned on top of it.
    """
    kps = getattr(face, 'kps', None)
    if kps is None:
        return None
    kps = np.asarray(kps, dtype=np.float32)
    if kps.ndim != 2 or kps.shape[0] < 5:
        return None

    left_eye, right_eye, nose, left_mouth, right_mouth = kps[:5]
    eye_dist = abs(float(right_eye[0]) - float(left_eye[0]))
    # Degenerate-face guard: eyes closer than ~1% of the frame width (or
    # pathologically overlapping) mean a tiny or noisy detection whose
    # landmarks would produce a confident but wrong pose; report None so
    # the caller treats the face as unmeasurable instead.
    if eye_dist < max(1.0, 0.01 * float(frame_width or 0)):
        return None

    eye_mid_x = (float(left_eye[0]) + float(right_eye[0])) / 2.0
    yaw_ratio = (float(nose[0]) - eye_mid_x) / eye_dist
    yaw = math.degrees(math.atan(yaw_ratio / YAW_NOSE_PROTRUSION))

    eye_mid_y = (float(left_eye[1]) + float(right_eye[1])) / 2.0
    mouth_mid_y = (float(left_mouth[1]) + float(right_mouth[1])) / 2.0
    # Image y grows downward, so the mouth (bigger y) is BELOW the eyes:
    # the eye-to-mouth span and the nose's height above the mouth line
    # are both positive in this orientation.
    mouth_eye_span = mouth_mid_y - eye_mid_y
    if mouth_eye_span < 1.0:
        return None
    nose_height = mouth_mid_y - float(nose[1])
    pitch_ratio = nose_height / mouth_eye_span
    pitch = math.degrees(math.atan(
        (pitch_ratio - PITCH_NOSE_FRACTION) / PITCH_NOSE_PROTRUSION))

    return {'yaw': float(yaw), 'pitch': float(pitch)}


def classify_pose(yaw, pitch):
    """Map a measured pose to one of POSE_ORDER's labels, or 'between'.

    'between' means the face is inside no usable band yet: either the
    turn or nod has started but is not far enough (between the front and
    side thresholds), or the yaw went past YAW_TOO_FAR (too far to
    print). A clear sideways turn dominates: 'left'/'right' have no
    pitch gate, while 'up'/'down' additionally require the yaw to stay
    inside the side threshold.
    """
    if yaw is None or pitch is None:
        return None
    if abs(yaw) > YAW_TOO_FAR:
        return 'between'
    if yaw >= YAW_SIDE_MIN:
        return 'left'
    if yaw <= -YAW_SIDE_MIN:
        return 'right'
    if pitch >= PITCH_SIDE_MIN:
        return 'up'
    if pitch <= -PITCH_SIDE_MIN:
        return 'down'
    if abs(yaw) < YAW_FRONT_MAX and abs(pitch) < PITCH_FRONT_MAX:
        return 'front'
    return 'between'


def pose_hint(next_pose, measured, yaw=None, pitch=None):
    """Coaching line while the pupil is asked to hold `next_pose`.

    '' when the measured pose matches. Otherwise one of the fixed
    coaching lines (the exact words are part of the enrollment contract,
    see tests/test_enroll_pose.py):
      'The other way, please'           mirror pair, turned the wrong way
      'Too far, come back a little'     yawed past YAW_TOO_FAR
      'Turn a little more'              a side pose is asked, between bands
      'Look straight at the camera'     a side pose or the front is asked,
                                        and the face reads front or just
                                        off front
      'Hold still, look at the camera'  anything else (up or down asked,
                                        face off front or turned)
    """
    if measured == next_pose:
        return ''
    if measured is None:
        # Nothing to coach: no face, or more than one (with no face measured
        # the mirror test below matched None against the front pose and said
        # "The other way, please").
        return ''
    if MIRROR_POSES.get(next_pose) == measured:
        return "The other way, please"
    if measured == 'between':
        if yaw is not None and abs(yaw) > YAW_TOO_FAR:
            return "Too far, come back a little"
        if next_pose in MIRROR_POSES:
            return "Turn a little more"
        if next_pose == 'front':
            return "Look straight at the camera"
        return "Hold still, look at the camera"
    if next_pose in MIRROR_POSES and measured == 'front':
        return "Look straight at the camera"
    return "Hold still, look at the camera"
