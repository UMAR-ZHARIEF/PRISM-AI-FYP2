"""
Camera-free tests for tiled_detect.py.

FakeDetector stands in for SCRFD: faces are solid rectangles painted into a
synthetic frame, each with its own grey value. Whatever part of a rectangle
is visible in the crop it is handed comes back as a box (so a face cut by a
tile edge yields a truncated box, as with the real model), and — like SCRFD
at 640x640 — faces smaller than MIN_PX after the downscale to the detector
input are missed. Cut faces get a HIGHER score than complete ones, to prove
the merge prefers completeness over score.

Run:  venv/Scripts/python.exe -m unittest test_tiled_detect -v
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import numpy as np

from tiled_detect import (detect_tiled, merge_detections, tile_grid,
                          tile_starts)

INPUT = 640
MIN_PX = 16


def kps_for(box):
    x1, y1, x2, y2 = box
    w, h = x2 - x1, y2 - y1
    rel = [(0.3, 0.4), (0.7, 0.4), (0.5, 0.6), (0.35, 0.8), (0.65, 0.8)]
    return [(x1 + rx * w, y1 + ry * h) for rx, ry in rel]


class FakeDetector:
    def __init__(self, use_kps=True):
        self.use_kps = use_kps
        self.calls = []  # crop shapes seen

    def detect(self, img, max_num=0, metric="default"):
        h, w = img.shape[:2]
        self.calls.append((w, h))
        scale = min(INPUT / w, INPUT / h)  # SCRFD letterbox-resizes to fit
        grey = img[:, :, 0]
        dets, kpss = [], []
        for v in np.unique(grey):
            if v == 0:
                continue
            ys, xs = np.nonzero(grey == v)
            box = (float(xs.min()), float(ys.min()), float(xs.max() + 1), float(ys.max() + 1))
            if (box[3] - box[1]) * scale < MIN_PX:
                continue  # too small after resize to the detector input
            cut = box[0] == 0 or box[1] == 0 or box[2] == w or box[3] == h
            dets.append([*box, 0.99 if cut else 0.80])
            kpss.append(kps_for(box))
        d = np.array(dets, dtype=np.float32).reshape(-1, 5)
        k = np.array(kpss, dtype=np.float32).reshape(-1, 5, 2)
        return d, (k if self.use_kps else None)


def make_frame(w, h, faces):
    """faces: list of (x1, y1, x2, y2); returns frame with face i painted i+1."""
    frame = np.zeros((h, w, 3), dtype=np.uint8)
    for i, (x1, y1, x2, y2) in enumerate(faces):
        frame[y1:y2, x1:x2] = i + 1
    return frame


def sorted_boxes(dets):
    return sorted(tuple(round(float(v)) for v in d[:4]) for d in dets)


class TileLayout(unittest.TestCase):
    def test_1080p_is_4x2(self):
        grid = tile_grid(1920, 1080, 640, 160)
        self.assertEqual(len(grid), 8)
        self.assertEqual(tile_starts(1920, 640, 160), [0, 427, 853, 1280])
        self.assertEqual(tile_starts(1080, 640, 160), [0, 440])
        for x0, y0, x1, y1 in grid:
            self.assertEqual((x1 - x0, y1 - y0), (640, 640))
            self.assertTrue(0 <= x0 and x1 <= 1920 and 0 <= y0 and y1 <= 1080)
        # every pixel covered; neighbours overlap by >= 160
        xs = tile_starts(1920, 640, 160)
        self.assertTrue(all(b - a <= 640 - 160 for a, b in zip(xs, xs[1:])))
        cover = np.zeros((1080, 1920), bool)
        for x0, y0, x1, y1 in grid:
            cover[y0:y1, x0:x1] = True
        self.assertTrue(cover.all())

    def test_frame_smaller_than_tile(self):
        self.assertEqual(tile_grid(500, 400, 640, 160), [(0, 0, 500, 400)])
        # wide but short: one row, crops clamped to the frame height
        grid = tile_grid(1280, 480, 640, 160)
        self.assertEqual(grid, [(0, 0, 640, 480), (320, 0, 960, 480), (640, 0, 1280, 480)])

    def test_bad_overlap(self):
        with self.assertRaises(ValueError):
            tile_starts(1920, 640, 640)


class Remapping(unittest.TestCase):
    def test_far_face_found_and_mapped(self):
        face = (1700, 900, 1720, 924)  # 24 px tall: 8 px after 1/3 downscale
        frame = make_frame(1920, 1080, [face])
        det = FakeDetector()
        d_full, _ = det.detect(frame)
        self.assertEqual(len(d_full), 0)  # plain full-frame pass misses it
        dets, kpss = detect_tiled(frame, FakeDetector())
        self.assertEqual(sorted_boxes(dets), [face])
        np.testing.assert_allclose(kpss[0], np.array(kps_for(face), np.float32), atol=1e-3)
        self.assertEqual(dets.dtype, np.float32)
        self.assertEqual(kpss.shape, (1, 5, 2))

    def test_accepts_faceanalysis_like_object(self):
        class App:
            det_model = FakeDetector()
        frame = make_frame(1920, 1080, [(100, 100, 140, 150)])
        dets, _ = detect_tiled(frame, App())
        self.assertEqual(sorted_boxes(dets), [(100, 100, 140, 150)])


class Merging(unittest.TestCase):
    def test_face_on_tile_boundary_keeps_complete_box(self):
        # x 600-680 crosses tile 0's right edge (640): tile 0 sees a cut
        # 600-640 box scored 0.99, tile 1 (427-1067) the full one at 0.80.
        face = (600, 200, 680, 290)
        frame = make_frame(1920, 1080, [face])
        dets, kpss = detect_tiled(frame, FakeDetector(), full_pass=False)
        self.assertEqual(sorted_boxes(dets), [face])
        np.testing.assert_allclose(kpss[0], np.array(kps_for(face), np.float32), atol=1e-3)

    def test_face_bigger_than_overlap_comes_from_full_pass(self):
        face = (500, 100, 1200, 900)  # wider than a tile: every tile cuts it
        frame = make_frame(1920, 1080, [face])
        dets, _ = detect_tiled(frame, FakeDetector())
        self.assertEqual(sorted_boxes(dets), [face])
        # without the full pass only tile fragments exist and they do not
        # all collapse into one box — this is why full_pass defaults to True
        dets2, _ = detect_tiled(frame, FakeDetector(), full_pass=False)
        self.assertGreater(len(dets2), 1)

    def test_classroom_30_faces(self):
        faces = []
        # back rows: 3 rows x 8 small faces (18-30 px tall); front: 6 big
        for r, (y, s) in enumerate([(120, 20), (300, 26), (480, 32)]):
            for c in range(8):
                x = 60 + c * 230
                faces.append((x, y, x + s, y + int(s * 1.2)))
        for c in range(6):
            x = 40 + c * 310
            faces.append((x, 700, x + 220, 1000))
        frame = make_frame(1920, 1080, faces)
        full, _ = FakeDetector().detect(frame)
        tiled, kp = detect_tiled(frame, FakeDetector())
        print(f"\n  synthetic classroom: full-frame {len(full)}/30, tiled {len(tiled)}/30")
        self.assertLess(len(full), 30)
        self.assertEqual(sorted_boxes(tiled), sorted(faces))
        self.assertEqual(kp.shape, (30, 5, 2))

    def test_small_frame_single_pass(self):
        face = (100, 100, 160, 170)
        frame = make_frame(500, 400, [face])
        det = FakeDetector()
        dets, _ = detect_tiled(frame, det)
        self.assertEqual(len(det.calls), 1)  # no duplicate full pass
        self.assertEqual(sorted_boxes(dets), [face])

    def test_no_faces_and_no_kps(self):
        frame = make_frame(1920, 1080, [])
        dets, kpss = detect_tiled(frame, FakeDetector())
        self.assertEqual(dets.shape, (0, 5))
        self.assertEqual(kpss.shape, (0, 5, 2))
        frame = make_frame(1920, 1080, [(10, 10, 60, 70)])
        dets, kpss = detect_tiled(frame, FakeDetector(use_kps=False))
        self.assertEqual(len(dets), 1)
        self.assertIsNone(kpss)

    def test_merge_rules(self):
        dets = np.array([[0, 0, 100, 100, 0.7],    # complete
                         [0, 0, 50, 100, 0.99],    # cut half: IoU 0.5, inside
                         [200, 0, 300, 100, 0.9],  # separate face
                         [205, 0, 305, 100, 0.95]],  # duplicate, higher score
                        dtype=np.float32)
        keep = merge_detections(dets, [False, True, False, False], iou=0.4)
        self.assertEqual(list(keep), [3, 0])

    def test_max_num(self):
        faces = [(100, 100, 140, 150), (400, 100, 600, 300), (800, 100, 900, 220)]
        frame = make_frame(1920, 1080, faces)
        dets, kpss = detect_tiled(frame, FakeDetector(), max_num=2)
        self.assertEqual(sorted_boxes(dets), sorted(faces[1:]))
        self.assertEqual(len(kpss), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
