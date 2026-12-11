"""
PRISM-AI Edge Service — tiled face detection for far (back-row) faces.

SCRFD under DirectML only runs at 640x640 input, so a 1080p frame is shrunk
3x before detection and back-row faces drop below the detector's minimum
size. This module runs the same detector on overlapping 640x640 crops at
native resolution, plus one ordinary full-frame pass (close-up faces are
bigger than a tile's overlap and get split between tiles; the full pass
catches them whole), maps every box and keypoint back to frame coordinates
and merges duplicates.

Output matches SCRFD.detect() exactly — the same thing FaceAnalysis.get()
consumes:
    dets : float32 (N, 5)    [x1, y1, x2, y2, score] in frame pixels
    kpss : float32 (N, 5, 2) left eye, right eye, nose, left mouth,
                             right mouth (x, y) — or None if the detector
                             has no keypoint head

Standalone on purpose: face_recognition.py is not touched. get_faces_tiled()
is the drop-in replacement for `app.get(frame)` when wiring it in.
"""

import math

import numpy as np

# A box edge within this many pixels of an interior tile edge means the face
# was probably cut by the tile — such boxes lose to complete ones in the merge.
EDGE_MARGIN = 4
# Second suppression rule besides IoU: a box mostly inside an already-kept
# box (intersection / smaller area) is a fragment of the same face. Half a
# face against the whole face has IoU 0.5 at best, a quarter only 0.25, so
# IoU alone lets fragments through.
CONTAIN_THRESH = 0.6


def tile_starts(length, tile, overlap):
    """Start offsets along one axis: tiles of `tile` px overlapping by at
    least `overlap` px, spread evenly, first at 0, last flush with the end.
    A dimension no longer than one tile gets a single tile at 0."""
    if length <= tile:
        return [0]
    stride = tile - overlap
    if stride <= 0:
        raise ValueError(f"overlap ({overlap}) must be smaller than tile ({tile})")
    n = math.ceil((length - tile) / stride) + 1
    span = length - tile
    return [int(round(i * span / (n - 1))) for i in range(n)]


def tile_grid(width, height, tile=640, overlap=160):
    """List of (x0, y0, x1, y1) crops covering a width x height frame.
    Tiles never leave the frame; on a frame smaller than `tile` the crop is
    the frame's own size along that axis (the detector letterboxes it)."""
    tw, th = min(tile, width), min(tile, height)
    return [(x, y, x + tw, y + th)
            for y in tile_starts(height, tile, overlap)
            for x in tile_starts(width, tile, overlap)]


def _resolve_detector(detector):
    """Accept a FaceAnalysis app (uses its .det_model) or any object with
    SCRFD's detect(img, max_num=0, metric='default') signature."""
    return getattr(detector, "det_model", detector)


def _run(det, img):
    dets, kpss = det.detect(img, max_num=0, metric="default")
    dets = np.asarray(dets, dtype=np.float32).reshape(-1, 5)
    if kpss is not None:
        kpss = np.asarray(kpss, dtype=np.float32).reshape(-1, 5, 2)
    return dets, kpss


def _touches_cut(box, crop, frame_w, frame_h, margin=EDGE_MARGIN):
    """True if `box` (frame coords) hugs an edge of `crop` that lies inside
    the frame — i.e. the face may continue in a neighbouring tile."""
    x0, y0, x1, y1 = crop
    return ((x0 > 0 and box[0] <= x0 + margin) or
            (y0 > 0 and box[1] <= y0 + margin) or
            (x1 < frame_w and box[2] >= x1 - margin) or
            (y1 < frame_h and box[3] >= y1 - margin))


def merge_detections(dets, truncated, iou=0.4, contain=CONTAIN_THRESH):
    """Greedy NMS that prefers complete boxes over tile-cut ones, then the
    higher score. A candidate is dropped when its IoU with a kept box
    exceeds `iou` or when most of it (`contain`) lies inside a kept box.
    Returns the kept indices in priority order."""
    n = dets.shape[0]
    if n == 0:
        return np.zeros(0, dtype=np.int64)
    truncated = np.asarray(truncated, dtype=bool)
    # lexsort: last key is primary -> complete first, then score descending
    order = np.lexsort((-dets[:, 4], truncated))
    x1, y1, x2, y2 = dets[:, 0], dets[:, 1], dets[:, 2], dets[:, 3]
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    keep = []
    while order.size:
        i = order[0]
        keep.append(i)
        rest = order[1:]
        w = np.maximum(0.0, np.minimum(x2[i], x2[rest]) - np.maximum(x1[i], x1[rest]))
        h = np.maximum(0.0, np.minimum(y2[i], y2[rest]) - np.maximum(y1[i], y1[rest]))
        inter = w * h
        union = areas[i] + areas[rest] - inter
        ovr = np.where(union > 0, inter / np.maximum(union, 1e-6), 0.0)
        smaller = np.minimum(areas[i], areas[rest])
        ios = np.where(smaller > 0, inter / np.maximum(smaller, 1e-6), 0.0)
        order = rest[(ovr <= iou) & (ios <= contain)]
    return np.asarray(keep, dtype=np.int64)


def detect_tiled(frame, detector, tile=640, overlap=160, full_pass=True,
                 iou=0.4, contain=CONTAIN_THRESH, max_num=0):
    """Detect faces on overlapping native-resolution tiles (+ a full-frame
    pass) and merge them.

    frame     : HxWx3 uint8 BGR image (any size).
    detector  : FaceAnalysis app or its SCRFD det_model.
    tile      : crop size in px (640 = SCRFD's DirectML input, so no resize).
    overlap   : minimum tile overlap in px. A face narrower than this always
                fits whole in at least one tile; bigger faces rely on the
                full pass. 160 gives a 4x2 grid on 1920x1080.
    full_pass : also run the detector on the whole (downscaled) frame.
    iou       : NMS IoU threshold for duplicates across tiles/passes.
    contain   : intersection-over-smaller-box threshold for fragments.
    max_num   : keep at most this many faces, largest first (0 = all).

    Returns (dets float32 (N,5), kpss float32 (N,5,2) or None) in frame
    coordinates — the same shapes as SCRFD.detect().
    """
    det = _resolve_detector(detector)
    fh, fw = frame.shape[:2]
    all_dets, all_kps, truncated = [], [], []
    has_kps = True

    crops = tile_grid(fw, fh, tile, overlap)
    whole = (0, 0, fw, fh)
    # A single tile that already is the whole frame makes the full pass a
    # pure duplicate — skip it.
    passes = list(crops)
    if full_pass and crops != [whole]:
        passes.append(whole)

    for crop in passes:
        x0, y0, x1, y1 = crop
        d, k = _run(det, frame[y0:y1, x0:x1])
        if d.shape[0] == 0:
            if k is None:
                has_kps = False
            continue
        d = d.copy()
        d[:, [0, 2]] += x0
        d[:, [1, 3]] += y0
        if k is None:
            has_kps = False
        else:
            k = k.copy()
            k[:, :, 0] += x0
            k[:, :, 1] += y0
            all_kps.append(k)
        all_dets.append(d)
        truncated.extend(_touches_cut(b, crop, fw, fh) for b in d)

    if not all_dets:
        return (np.zeros((0, 5), dtype=np.float32),
                np.zeros((0, 5, 2), dtype=np.float32) if has_kps else None)

    dets = np.vstack(all_dets)
    # Clip to the frame: the detector may regress slightly past a crop edge.
    dets[:, [0, 2]] = np.clip(dets[:, [0, 2]], 0, fw)
    dets[:, [1, 3]] = np.clip(dets[:, [1, 3]], 0, fh)
    kpss = np.vstack(all_kps) if has_kps else None

    keep = merge_detections(dets, truncated, iou=iou, contain=contain)
    dets = dets[keep]
    if kpss is not None:
        kpss = kpss[keep]

    if max_num > 0 and dets.shape[0] > max_num:
        area = (dets[:, 2] - dets[:, 0]) * (dets[:, 3] - dets[:, 1])
        top = np.argsort(area)[::-1][:max_num]
        dets = dets[top]
        if kpss is not None:
            kpss = kpss[top]
    return dets, kpss


def get_faces_tiled(app, frame, **kwargs):
    """Drop-in for FaceAnalysis.get(frame): tiled detection, then every
    non-detection model (ArcFace here) runs on each face, exactly as
    insightface's own get() does. Returns a list of insightface Face."""
    from insightface.app.common import Face

    dets, kpss = detect_tiled(frame, app.det_model, **kwargs)
    faces = []
    for i in range(dets.shape[0]):
        face = Face(bbox=dets[i, 0:4], kps=None if kpss is None else kpss[i],
                    det_score=dets[i, 4])
        for taskname, model in app.models.items():
            if taskname == "detection":
                continue
            model.get(frame, face)
        faces.append(face)
    return faces
