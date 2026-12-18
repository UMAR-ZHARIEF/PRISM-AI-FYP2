"""
PRISM-AI accuracy probe: runs the real models on the live camera and logs,
for every sampled frame and face, the numbers behind each decision.

    python scripts/accuracy_probe.py --seconds 60 --out D:/some/folder

Camera comes from --camera or PRISM_CAMERA. Writes probe.csv (one row per
face per sample) and an annotated snapshot every --snap-every seconds, then
prints a summary. Snapshots show faces: keep them out of git and delete them
after review.
"""
import argparse
import csv
import os
import sys
import threading
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
EDGE_DIR = REPO_ROOT / "ai-service" / "edge"
sys.path.insert(0, str(EDGE_DIR))

import cv2  # noqa: E402
import numpy as np  # noqa: E402

from camera_source import describe_source, open_capture, parse_source  # noqa: E402
from face_recognition import (  # noqa: E402
    EMOTION_MIN_SCORE,
    EMOTION_MODEL_PATH,
    EmotionEngine,
    crop_face_with_padding,
    head_turn_ratio,
    init_face_app,
    is_head_turned,
    load_enrolled_students,
)


class LatestFrame:
    """Reads the stream on a thread so each sample is the newest frame,
    not one that sat in the RTSP buffer while the models ran."""

    def __init__(self, cap):
        self.cap, self.frame, self.lock = cap, None, threading.Lock()
        self.running = True
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while self.running:
            ok, f = self.cap.read()
            if ok:
                with self.lock:
                    self.frame = f

    def get(self):
        with self.lock:
            return None if self.frame is None else self.frame.copy()


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--camera", default=os.environ.get("PRISM_CAMERA", "0"))
    p.add_argument("--seconds", type=float, default=60)
    p.add_argument("--interval", type=float, default=0.5, help="seconds between samples")
    p.add_argument("--snap-every", type=float, default=5)
    p.add_argument("--threshold", type=float, default=0.4)
    p.add_argument("--det-size", type=int, default=640)
    p.add_argument("--out", required=True)
    a = p.parse_args()

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    source = parse_source(a.camera.strip())

    app = init_face_app(det_size=(a.det_size, a.det_size))
    emo = EmotionEngine(EMOTION_MODEL_PATH, ["CPUExecutionProvider"])
    names, embs, _ = load_enrolled_students()
    if not names:
        sys.exit("No one enrolled")
    embs = np.stack(embs)

    cap = open_capture(source)
    if not cap.isOpened():
        sys.exit(f"Could not open {describe_source(source)}")
    grab = LatestFrame(cap)
    while grab.get() is None:
        time.sleep(0.05)
    print(f"[PROBE] {describe_source(source)} open; sampling {a.seconds}s", flush=True)

    rows, t_start, last_snap, n_samples = [], time.time(), -1e9, 0
    while time.time() - t_start < a.seconds:
        t0 = time.time()
        frame = grab.get()
        n_samples += 1
        t = round(t0 - t_start, 1)
        faces = app.get(frame)
        ann = frame.copy()
        if not faces:
            rows.append({"t": t, "face": 0})
        for i, f in enumerate(faces):
            x1, y1, x2, y2 = f.bbox.astype(int)
            emb = f.normed_embedding
            sims = embs @ emb
            best = int(np.argmax(sims))
            sim = float(sims[best])
            # None = keypoints degenerate (full side profile); the live
            # service fails open there, so mirror it and log -1.
            turn = head_turn_ratio(f.kps)
            turned = is_head_turned(f.kps)
            turn = -1.0 if turn is None else turn
            label, score = "", 0.0
            if not turned:
                res = emo.classify_face_detailed(crop_face_with_padding(frame, f.bbox))
                if res is not None:
                    label, score = res[0], float(res[2])
            who = names[best] if sim >= a.threshold else "Unknown"
            rows.append({
                "t": t, "face": i + 1, "det_score": round(float(f.det_score), 3),
                "w": x2 - x1, "h": y2 - y1, "turn_ratio": round(float(turn), 3),
                "turned": int(turned), "best_name": names[best], "similarity": round(sim, 3),
                "recognised": int(who != "Unknown"), "emotion": label,
                "emotion_score": round(score, 3), "emotion_shown": int(score >= EMOTION_MIN_SCORE),
            })
            col = (0, 200, 0) if who != "Unknown" else (0, 0, 255)
            cv2.rectangle(ann, (x1, y1), (x2, y2), col, 2)
            cv2.putText(ann, f"{who} sim={sim:.2f} turn={turn:.2f} {label}:{score:.2f}",
                        (x1, max(15, y1 - 8)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, col, 2)
        if t0 - last_snap >= a.snap_every:
            cv2.putText(ann, f"t={t}s", (10, 60), cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 255, 255), 2)
            cv2.imwrite(str(out / f"snap_{int(t):03d}.jpg"), ann)
            last_snap = t0
        time.sleep(max(0, a.interval - (time.time() - t0)))

    grab.running = False
    cap.release()

    keys = ["t", "face", "det_score", "w", "h", "turn_ratio", "turned", "best_name",
            "similarity", "recognised", "emotion", "emotion_score", "emotion_shown"]
    with open(out / "probe.csv", "w", newline="", encoding="utf-8") as fh:
        wr = csv.DictWriter(fh, fieldnames=keys)
        wr.writeheader()
        wr.writerows(rows)

    fr = [r for r in rows if r.get("face")]
    front = [r for r in fr if not r["turned"]]
    print(f"\n[SUMMARY] samples={n_samples} face_rows={len(fr)} no_face={n_samples - len({r['t'] for r in fr})}")
    if fr:
        sims = np.array([r["similarity"] for r in fr])
        print(f"  similarity all: min {sims.min():.2f} median {np.median(sims):.2f} max {sims.max():.2f}")
        print(f"  recognised all: {sum(r['recognised'] for r in fr)}/{len(fr)}")
    if front:
        fs = np.array([r["similarity"] for r in front])
        print(f"  facing camera: {len(front)} rows, recognised {sum(r['recognised'] for r in front)}, "
              f"sim median {np.median(fs):.2f}, face width median {int(np.median([r['w'] for r in front]))}px")
        print(f"  emotion shown: {sum(r['emotion_shown'] for r in front)}/{len(front)}; "
              f"labels: {sorted({r['emotion'] for r in front if r['emotion']})}")
    print(f"  turned rows: {len(fr) - len(front)}")
    print(f"[SAVED] {out}")


if __name__ == "__main__":
    main()
