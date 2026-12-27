"""
PRISM-AI accuracy test: guided trials on the live camera, every prediction
recorded against the known right answer, results table written at the end.

    python scripts/accuracy_test.py --people "Ali,Siti,Hazwan" --out D:/prism-accuracy

Camera: --camera or PRISM_CAMERA. Trials: scripts/accuracy_scenarios.json.
Participants must already be enrolled (enroll_student.py), names as enrolled.

In the window:  SPACE start trial | S skip trial | Q quit (report still written)

Outputs in a new folder under --out: samples.csv (one row per face per sample)
and report.md (the tables). No images are saved unless --snapshots is given.
Rerun one report from a CSV:  --report-only path/to/samples.csv --people ...
"""
import argparse
import csv
import json
import os
import re
import statistics
import sys
import threading
import time
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
EDGE_DIR = REPO_ROOT / "ai-service" / "edge"
sys.path.insert(0, str(EDGE_DIR))

# Model labels grouped into the three emotions participants are asked to act.
# Anything else (Angry, Disgust) counts as a wrong label. The lowercase labels
# happy / upset / worried / focused come from the current 4-class model, whose
# "upset" also covers angry and disgusted faces. The capitalised ones are the
# older 10-class labels, kept so --report-only still works on earlier CSVs.
EMOTION_GROUPS = {
    "happy": {"Happy", "Excited", "happy"},
    "sad": {"Sad", "Worried", "Fear", "upset", "worried"},
    "neutral": {"neutral", "Serious", "Thinking", "focused"},
}
COLUMNS = ["trial", "kind", "participant", "distance_m", "angle", "expect_emotion",
           "expect_away", "t", "n_faces", "face", "det_score", "w", "h", "turn_ratio",
           "turned", "pred_name", "similarity", "emotion", "emotion_score",
           "emotion_shown", "proc_ms"]


def bare(name):
    """'Ali (3A)' -> 'Ali', lower-cased for comparison."""
    return re.sub(r"\s*\([^)]*\)\s*$", "", name or "").strip().lower()


def flag(r, key):
    """CSV values are text: '0', '' and 'False' all mean off."""
    return str(r.get(key, "")).strip() not in ("", "0", "False", "false")


def emotion_group(label):
    for g, labels in EMOTION_GROUPS.items():
        if label in labels:
            return g
    return "other" if label else ""


# ── Report (pure: rows in, markdown out) ─────────────────────────────────────

def pct(n, d):
    return f"{100 * n / d:.0f}% ({n}/{d})" if d else "n/a"


def summarise(rows, people):
    """Build the markdown report from sample rows (dicts with COLUMNS keys)."""
    people_l = [p.lower() for p in people]
    by_trial = defaultdict(list)
    for r in rows:
        by_trial[r["trial"]].append(r)

    def samples(trial_rows):
        """Group rows of one trial into samples keyed by (participant, t)."""
        s = defaultdict(list)
        for r in trial_rows:
            s[(r["participant"], r["t"])].append(r)
        return s

    out = [f"# PRISM-AI accuracy report\n\nParticipants: {len(people)}. "
           f"Rows: {len(rows)}. Emotion groups: "
           + "; ".join(f"{g} = {', '.join(sorted(l))}" for g, l in EMOTION_GROUPS.items())
           + ". Readings are single frames (no smoothing); an emotion counts as "
             "shown only at or above the live service's minimum score.\n"]

    # 1. Detection + recognition per person trial (subject = face row 1)
    out.append("## 1. Detection and recognition (one person in front of the camera)\n")
    out.append("| Trial | Distance | Angle | Face found | Correct name | Unknown | Wrong person | Median similarity | Median face width |")
    out.append("|---|---|---|---|---|---|---|---|---|")
    for tid in sorted(by_trial):
        tr = by_trial[tid]
        if tr[0]["kind"] != "person" or flag(tr[0], "expect_emotion") or flag(tr[0], "expect_away"):
            continue
        s = samples(tr)
        found = correct = unknown = wrong = 0
        sims, widths = [], []
        for (who, _), rs in s.items():
            subj = rs[0]
            if not int(subj["n_faces"]):
                continue
            found += 1
            sims.append(float(subj["similarity"]))
            widths.append(int(subj["w"]))
            pred = bare(subj["pred_name"])
            if pred == who.lower():
                correct += 1
            elif pred == "unknown":
                unknown += 1
            else:
                wrong += 1
        n = len(s)
        out.append(f"| {tid} | {tr[0]['distance_m']} m | {tr[0]['angle']} | {pct(found, n)} | "
                   f"{pct(correct, found)} | {pct(unknown, found)} | {pct(wrong, found)} | "
                   f"{statistics.median(sims):.2f} | {int(statistics.median(widths)) if widths else '-'} px |"
                   if sims else f"| {tid} | {tr[0]['distance_m']} m | {tr[0]['angle']} | {pct(found, n)} | - | - | - | - | - |")
    out.append("\nCorrect/Unknown/Wrong are out of the samples where a face was found.\n")

    # Per-participant recognition across the front-facing trials
    out.append("### Recognition per participant (front-facing trials)\n")
    out.append("| Participant | Correct name | Median similarity |")
    out.append("|---|---|---|")
    per = defaultdict(lambda: [0, 0, []])
    for r in rows:
        if r["kind"] == "person" and r["angle"] == "front" and not flag(r, "expect_emotion") \
                and str(r["face"]) == "1":
            p = per[r["participant"]]
            p[1] += 1
            p[2].append(float(r["similarity"]))
            if bare(r["pred_name"]) == r["participant"].lower():
                p[0] += 1
    for who, (c, n, sims) in sorted(per.items()):
        out.append(f"| {who} | {pct(c, n)} | {statistics.median(sims):.2f} |")
    out.append("")

    # 2. Emotion
    out.append("## 2. Emotion (acted on cue at 2 m)\n")
    out.append("| Asked for | Samples with a face | Shown correct | Shown wrong | Not shown (unsure or head turned) | Labels shown |")
    out.append("|---|---|---|---|---|---|")
    confusion = defaultdict(Counter)
    for tid in sorted(by_trial):
        tr = by_trial[tid]
        exp = tr[0]["expect_emotion"]
        if not exp:
            continue
        n = ok = bad = none = 0
        labels = Counter()
        for _, rs in samples(tr).items():
            subj = rs[0]
            if not int(subj["n_faces"]):
                continue
            n += 1
            if int(subj["emotion_shown"] or 0):
                labels[subj["emotion"]] += 1
                g = emotion_group(subj["emotion"])
                confusion[exp][g] += 1
                if g == exp:
                    ok += 1
                else:
                    bad += 1
            else:
                none += 1
                confusion[exp]["not shown"] += 1
        out.append(f"| {exp} | {n} | {pct(ok, n)} | {pct(bad, n)} | {pct(none, n)} | "
                   f"{', '.join(f'{k} {v}' for k, v in labels.most_common()) or '-'} |")
    if confusion:
        cols = ["neutral", "happy", "sad", "other", "not shown"]
        out.append("\nConfusion (rows = asked for, columns = what the model showed):\n")
        out.append("| Asked \\ Shown | " + " | ".join(cols) + " |")
        out.append("|---|" + "---|" * len(cols))
        for exp in ["neutral", "happy", "sad"]:
            if exp in confusion:
                out.append(f"| {exp} | " + " | ".join(str(confusion[exp][c]) for c in cols) + " |")
    out.append("")

    # 3. Looking away
    out.append("## 3. Looking away\n")
    away_n = away_ok = 0
    for tid, tr in by_trial.items():
        if not flag(tr[0], "expect_away"):
            continue
        for _, rs in samples(tr).items():
            away_n += 1
            subj = rs[0]
            if not int(subj["n_faces"]) or int(subj["turned"] or 0):
                away_ok += 1
    out.append(f"Samples flagged as turned away or no face: {pct(away_ok, away_n)}. "
               "(The live service shows NOT FOCUSED after a person is turned for most of 10 s.)\n")

    # 4. Group
    out.append("## 4. Group (everyone together)\n")
    for tid, tr in by_trial.items():
        if tr[0]["kind"] != "group":
            continue
        s = samples(tr)
        det, named, wrong = [], [], 0
        for _, rs in s.items():
            faces = [r for r in rs if int(r["n_faces"])]
            det.append(len(faces))
            preds = {bare(r["pred_name"]) for r in faces}
            named.append(len(preds & set(people_l)))
            wrong += sum(1 for r in faces
                         if bare(r["pred_name"]) not in ("unknown", *people_l))
        k = len(people)
        out.append(f"- Expected faces per sample: {k}")
        out.append(f"- Faces detected per sample: median {statistics.median(det) if det else 0}, "
                   f"all {k} found in {pct(sum(d >= k for d in det), len(det))} of samples")
        out.append(f"- Participants correctly named per sample: median {statistics.median(named) if named else 0} of {k}")
        out.append(f"- Faces given a name that is not a participant: {wrong}\n")

    # 5. Strangers
    out.append("## 5. Strangers (not enrolled)\n")
    for tid, tr in by_trial.items():
        if tr[0]["kind"] != "stranger":
            continue
        faces = [r for r in tr if int(r["n_faces"])]
        fa = [r for r in faces if bare(r["pred_name"]) != "unknown"]
        out.append(f"- Stranger faces seen: {len(faces)}; wrongly given a name (false accept): {pct(len(fa), len(faces))}")
        if fa:
            out.append(f"- Names given: {dict(Counter(r['pred_name'] for r in fa))}; "
                       f"max similarity {max(float(r['similarity']) for r in fa):.2f}")
        out.append("")

    # 6. Speed
    ms = [float(r["proc_ms"]) for r in rows if r.get("proc_ms") not in (None, "")]
    if ms:
        med = statistics.median(ms)
        out.append("## 6. Speed\n")
        out.append(f"Median time to analyse one frame (detection + recognition + emotion): "
                   f"{med:.0f} ms, about {1000 / med:.1f} analysed frames per second "
                   "on this laptop. The live display runs faster; this is the analysis rate.\n")
    return "\n".join(out)


# ── Live session ─────────────────────────────────────────────────────────────

class LatestFrame:
    """Reads the stream on a thread so each sample is the newest frame."""

    def __init__(self, cap):
        self.cap, self.frame, self.lock, self.running = cap, None, threading.Lock(), True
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


def analyse(frame, models, threshold):
    """Run the live service's models on one frame; one dict per face, largest first."""
    import numpy as np
    from face_recognition import crop_face_with_padding, head_turn_ratio, is_head_turned
    app, emo, names, embs = models
    faces = sorted(app.get(frame), key=lambda f: -(f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]))
    res = []
    for f in faces:
        x1, y1, x2, y2 = f.bbox.astype(int)
        sims = embs @ f.normed_embedding
        best = int(np.argmax(sims))
        sim = float(sims[best])
        ratio = head_turn_ratio(f.kps)
        turned = is_head_turned(f.kps)
        label, score = "", 0.0
        if not turned:  # same gate as the live service
            r = emo.classify_face_detailed(crop_face_with_padding(frame, f.bbox))
            if r is not None:
                label, score = r[0], float(r[2])
        res.append({
            "box": (x1, y1, x2, y2), "det_score": round(float(f.det_score), 3),
            "w": int(x2 - x1), "h": int(y2 - y1),
            "turn_ratio": -1 if ratio is None else round(float(ratio), 3), "turned": int(turned),
            "pred_name": names[best] if sim >= threshold else "Unknown",
            "similarity": round(sim, 3), "emotion": label, "emotion_score": round(score, 3),
            "emotion_shown": int(score >= emo.min_score),
        })
    return res


def draw(frame, faces, lines, colour=(0, 255, 255)):
    import cv2
    for f in faces:
        ok = f["pred_name"] != "Unknown"
        c = (0, 200, 0) if ok else (0, 0, 255)
        x1, y1, x2, y2 = f["box"]
        cv2.rectangle(frame, (x1, y1), (x2, y2), c, 2)
        emo = f"{f['emotion']} {f['emotion_score']:.2f}" if f["emotion"] else ("turned" if f["turned"] else "")
        cv2.putText(frame, f"{f['pred_name']} {f['similarity']:.2f} {emo}", (x1, max(15, y1 - 8)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.5, c, 2)
    y = 30
    for ln in lines:
        cv2.putText(frame, ln, (12, y), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 0, 0), 4)
        cv2.putText(frame, ln, (12, y), cv2.FONT_HERSHEY_SIMPLEX, 0.8, colour, 2)
        y += 32
    return frame


def run_session(a, people, scenario, out_dir):
    import cv2
    import numpy as np
    from camera_source import describe_source, open_capture, parse_source
    from face_recognition import EmotionEngine, init_face_app, load_enrolled_students

    app = init_face_app(det_size=(a.det_size, a.det_size))
    emo = EmotionEngine(Path(a.emotion_model), ["CPUExecutionProvider"])
    names, embs, _ = load_enrolled_students()
    enrolled = {bare(n) for n in names}
    missing = [p for p in people if p.lower() not in enrolled]
    if missing:
        sys.exit(f"Not enrolled: {missing}. Enrolled: {sorted(enrolled)}")
    models = (app, emo, names, np.stack(embs))

    source = parse_source(a.camera.strip())
    cap = open_capture(source)
    if not cap.isOpened():
        sys.exit(f"Could not open {describe_source(source)}")
    grab = LatestFrame(cap)
    while grab.get() is None:
        time.sleep(0.05)

    # Expand the scenario into the run order.
    plan = []
    only = set(a.only.split(",")) if a.only else None
    for t in scenario["trials"]:
        if only and t["id"] not in only:
            continue
        if t["kind"] == "person":
            plan += [(t, p) for p in people]
    for t in scenario["trials"]:
        if (not only or t["id"] in only) and t["kind"] != "person":
            plan.append((t, "GROUP" if t["kind"] == "group" else "STRANGER"))
    # Person trials grouped by participant so each person does all theirs in a row.
    plan.sort(key=lambda x: (x[0]["kind"] != "person", people.index(x[1]) if x[1] in people else 0))

    interval = float(scenario.get("sample_interval_s", 0.5))
    csv_path = out_dir / "samples.csv"
    fh = open(csv_path, "w", newline="", encoding="utf-8")
    wr = csv.DictWriter(fh, fieldnames=COLUMNS)
    wr.writeheader()
    rows, win, quit_all = [], "PRISM-AI accuracy test", False
    cv2.namedWindow(win, cv2.WINDOW_NORMAL)

    for i, (t, who) in enumerate(plan):
        if quit_all:
            break
        head = f"[{i + 1}/{len(plan)}] {t['id']}  {who}: {t['title']}"
        # Wait for SPACE / S / Q with a live preview.
        while True:
            frame = grab.get()
            draw(frame, [], [head, "SPACE start   S skip   Q quit"])
            cv2.imshow(win, frame)
            k = cv2.waitKey(30) & 0xFF
            if k in (ord(" "), ord("s"), ord("q")):
                break
        if k == ord("q"):
            break
        if k == ord("s"):
            print(f"[SKIP] {head}", flush=True)
            continue
        end_cd = time.time() + 3
        while time.time() < end_cd:
            frame = grab.get()
            draw(frame, [], [head, f"Get ready... {int(end_cd - time.time()) + 1}"])
            cv2.imshow(win, frame)
            cv2.waitKey(30)
        print(f"[RUN ] {head}", flush=True)
        t0, last_faces, next_sample = time.time(), [], 0.0
        while (el := time.time() - t0) < t["duration_s"]:
            frame = grab.get()
            if el >= next_sample:
                p0 = time.time()
                last_faces = analyse(frame, models, a.threshold)
                proc = round((time.time() - p0) * 1000)
                base = {"trial": t["id"], "kind": t["kind"], "participant": who,
                        "distance_m": t["distance_m"], "angle": t["angle"],
                        "expect_emotion": t.get("expect_emotion", ""),
                        "expect_away": int(bool(t.get("expect_away"))),
                        "t": round(el, 1), "n_faces": len(last_faces), "proc_ms": proc}
                for j, f in enumerate(last_faces or [None]):
                    row = dict(base, face=j + 1 if f else 0)
                    if f:
                        row.update({k: f[k] for k in COLUMNS if k in f})
                    wr.writerow(row)
                    rows.append({k: str(row.get(k, "")) for k in COLUMNS})
                next_sample += interval
                if a.snapshots and int(el) % 10 == 0 and el - int(el) < interval:
                    snap = draw(frame.copy(), last_faces, [head])
                    cv2.imwrite(str(out_dir / f"{t['id']}_{who}_{int(el):02d}.jpg"), snap)
            draw(frame, last_faces, [head, f"RECORDING {t['duration_s'] - el:4.1f}s   Q quit"],
                 colour=(0, 0, 255))
            cv2.imshow(win, frame)
            if (cv2.waitKey(1) & 0xFF) == ord("q"):
                quit_all = True
                break
        fh.flush()

    fh.close()
    grab.running = False
    cap.release()
    cv2.destroyAllWindows()
    return rows


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--people", required=True, help="comma-separated participant names, as enrolled")
    p.add_argument("--camera", default=os.environ.get("PRISM_CAMERA", "0"))
    p.add_argument("--scenario", default=str(Path(__file__).with_name("accuracy_scenarios.json")))
    p.add_argument("--only", default="", help="comma-separated trial ids to run, e.g. P1,E2")
    p.add_argument("--threshold", type=float, default=0.4, help="match threshold (live default 0.4)")
    p.add_argument("--det-size", type=int, default=640)
    p.add_argument("--snapshots", action="store_true", help="save a frame every 10 s (shows faces)")
    p.add_argument("--out", default=str(REPO_ROOT / "accuracy-results"))
    p.add_argument("--report-only", default="", help="existing samples.csv: rebuild report.md only")
    p.add_argument("--emotion-model", default=str(EDGE_DIR / "emotion_4class_v1.onnx"),
                   help="emotion ONNX file to test (default: emotion_4class_v1.onnx, the live model)")
    a = p.parse_args()
    people = [x.strip() for x in a.people.split(",") if x.strip()]

    if a.report_only:
        src = Path(a.report_only)
        with open(src, encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        (src.parent / "report.md").write_text(summarise(rows, people), encoding="utf-8")
        print(f"[SAVED] {src.parent / 'report.md'}")
        return

    with open(a.scenario, encoding="utf-8") as fh:
        scenario = json.load(fh)
    out_dir = Path(a.out) / (datetime.now().strftime("run_%Y%m%d_%H%M%S_") + Path(a.emotion_model).stem)
    out_dir.mkdir(parents=True, exist_ok=True)
    rows = run_session(a, people, scenario, out_dir)
    report = summarise(rows, people)
    (out_dir / "report.md").write_text(report, encoding="utf-8")
    print(report)
    print(f"\n[SAVED] {out_dir}")


if __name__ == "__main__":
    main()
