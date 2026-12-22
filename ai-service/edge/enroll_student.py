"""
PRISM-AI Edge Service — Student Enrollment Tool
Captures facial embeddings from a webcam for student registration.
Uses InsightFace (SCRFD + ArcFace) for face detection and 512-d embedding extraction.

Usage:
    python enroll_student.py --name "Ahmad bin Ali" --class "3A" --camera 0
    python enroll_student.py --name "Ahmad bin Ali" --class "3A" --auto \
        --camera rtsp://USER:PASS@192.168.1.18:554/stream2

--camera takes a webcam index or a stream URL. Without --camera, the
PRISM_CAMERA env var is used (keeps the password out of shell history),
then 0.
"""

import argparse
import json
import os
import sys
import tempfile
import time
from pathlib import Path

import cv2
import numpy as np

import gpu_check
from camera_source import CameraError, describe_source, open_capture, parse_source, release_capture

# ── InsightFace Setup ─────────────────────────────────────────────────────────

def init_face_app(det_size=(640, 640)):
    """Initialize InsightFace FaceAnalysis on a GPU execution provider."""
    from insightface.app import FaceAnalysis

    # Same no-CPU-fallback gate as face_recognition.py — refuses (exit 3)
    # before the camera is ever opened.
    providers = gpu_check.require_gpu_providers()
    det_size = gpu_check.effective_det_size(providers, det_size)

    print("[INIT] Loading InsightFace models (SCRFD + ArcFace)...")
    print("[INIT] This may take a moment on first run (downloading models)...")

    app = FaceAnalysis(
        name="buffalo_l",
        providers=providers,
        # Enrollment also only needs bbox/kps/det_score/embedding — match
        # face_recognition.py and skip the genderage/landmark models.
        allowed_modules=["detection", "recognition"],
    )
    app.prepare(ctx_id=0, det_size=det_size)

    active = gpu_check.verify_gpu_active(app)
    print(f"[INIT] GPU inference active: {', '.join(sorted(active))}")
    print(f"[INIT] Models loaded successfully. Detection size: {det_size}")
    return app


# ── Database (Local JSON) ────────────────────────────────────────────────────

# PRISM_ENROLLED_DB lets the Express server point this at a separate file
# (AI_TEST_MODE uses enrolled_students.test.json); default is unchanged.
DB_PATH = Path(os.environ.get("PRISM_ENROLLED_DB") or (Path(__file__).parent / "enrolled_students.json"))


def load_database():
    """Load enrolled students from local JSON file."""
    if DB_PATH.exists():
        with open(DB_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    return {"students": []}


def save_database(db):
    """Save enrolled students to local JSON file, atomically.

    Writes a uniquely named temp file in the same directory, fsyncs it, then
    os.replace()s it over the original, so a crash mid-write can never leave
    a truncated enrolled_students.json behind. On Windows the replace can
    briefly fail with PermissionError while another process (Express or the
    recognition script) has the file open, so it is retried a few times.
    """
    db_path = Path(DB_PATH)
    fd, tmp_path = tempfile.mkstemp(
        prefix=f".{db_path.name}.", suffix=".tmp", dir=str(db_path.parent)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(db, f, indent=2, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(5):
            try:
                os.replace(tmp_path, db_path)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def add_student(db, name, class_name, embedding, student_uuid=None):
    """Add a new student to the database."""
    # max()+1, not len()+1: once entries can be deleted (admin remove-face),
    # len()+1 would reissue an id that is still in use.
    existing_ids = [s.get("id", 0) for s in db["students"]]
    student_id = max(existing_ids, default=0) + 1
    
    student = {
        "id": student_id,
        "name": name,
        "class": class_name,
        # Supabase UUID (None for local-only enrollments). Recognition sends
        # this alongside the match so attendance lands on the exact student.
        "student_uuid": student_uuid,
        "embedding": embedding.tolist(),  # Convert numpy array to list for JSON
        "enrolled_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    
    db["students"].append(student)
    save_database(db)
    return student_id


def _norm_name(name):
    return (name or "").strip().lower()


def find_existing_entry(students, name, student_uuid=None):
    """Return the stored entry this enrollment should replace, or None.

    With a Supabase UUID (the server always passes --student-id), match on
    student_uuid first. Fall back to the name ONLY for a legacy entry that
    has no UUID link yet (it gets linked on overwrite), so enrolling one
    child can never overwrite a namesake who is linked to a different UUID.
    Same rule as POST /api/ai/enroll/complete in server.js.

    Without a UUID (manual CLI run), match on the name as before.
    """
    target = _norm_name(name)
    if student_uuid:
        for student in students:
            if student.get("student_uuid") == student_uuid:
                return student
        for student in students:
            if (not student.get("student_uuid")
                    and _norm_name(student.get("name")) == target):
                return student
        return None
    for student in students:
        if _norm_name(student.get("name")) == target:
            return student
    return None


# ── Enrollment Logic ─────────────────────────────────────────────────────────

def capture_embeddings(app, camera_index=0, num_captures=5, delay_between=1.0,
                       auto=False):
    """
    Capture multiple face embeddings from the webcam.
    Returns the averaged embedding for robustness.
    
    Args:
        app: InsightFace FaceAnalysis instance
        camera_index: Webcam index (int) or stream URL (str)
        num_captures: Number of embeddings to capture and average
        delay_between: Seconds between captures
        auto: Capture automatically whenever exactly one clear face is seen
    
    Returns:
        numpy.ndarray: Averaged 512-d embedding, or None if failed
    """
    label = describe_source(camera_index)
    try:
        cap = open_capture(camera_index)
    except CameraError as e:
        # One machine-readable line first, so the back end can show the true
        # cause; the existing error lines and the None return stay as they are.
        print(f"[CAMERA_ERROR] {e}", flush=True)
        print(f"[ERROR] Cannot open {label}")
        print(f"[ERROR] {e}")
        return None

    if not cap.isOpened():
        print(f"[ERROR] Cannot open {label}")
        return None
    
    embeddings = []
    capture_count = 0
    last_capture = 0.0  # auto mode: time of the previous capture
    
    print(f"\n{'='*60}")
    print(f"  PRISM-AI Student Enrollment — Face Capture")
    print(f"  Capturing {num_captures} embeddings. Look at the camera.")
    if auto:
        print(f"  AUTO mode: captures when one clear face is seen | 'c' also captures | 'q' to quit")
    else:
        print(f"  Press 'c' to capture | 'q' to quit")
    print(f"{'='*60}\n")
    
    while capture_count < num_captures:
        ret, frame = cap.read()
        if not ret:
            print(f"[ERROR] Failed to read frame from {label}")
            break
        
        # Run face detection
        faces = app.get(frame)
        
        # Draw UI overlay
        display = frame.copy()
        status_text = f"Captures: {capture_count}/{num_captures}"
        cv2.putText(display, status_text, (10, 30), 
                    cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 255, 0), 2)
        
        if len(faces) == 0:
            cv2.putText(display, "No face detected - move closer", (10, 70),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 255), 2)
        elif len(faces) > 1:
            cv2.putText(display, "Multiple faces - only 1 person please", (10, 70),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 165, 255), 2)
            # Draw all detected faces
            for face in faces:
                bbox = face.bbox.astype(int)
                cv2.rectangle(display, (bbox[0], bbox[1]), (bbox[2], bbox[3]), 
                              (0, 165, 255), 2)
        else:
            # Exactly one face detected
            face = faces[0]
            bbox = face.bbox.astype(int)
            det_score = face.det_score
            
            # Draw bounding box (green = good)
            color = (0, 255, 0) if det_score > 0.5 else (0, 255, 255)
            cv2.rectangle(display, (bbox[0], bbox[1]), (bbox[2], bbox[3]), color, 2)
            
            # Draw confidence
            conf_text = f"Confidence: {det_score:.2f}"
            cv2.putText(display, conf_text, (bbox[0], bbox[1] - 10),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2)
            
            # Draw face landmarks
            if face.kps is not None:
                for kp in face.kps:
                    cv2.circle(display, (int(kp[0]), int(kp[1])), 3, (255, 0, 0), -1)
            
            hint = "Hold still - auto capturing" if auto else "Press 'c' to capture this face"
            cv2.putText(display, hint, (10, 70),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 0), 2)
        
        cv2.imshow("PRISM-AI Enrollment", display)
        key = cv2.waitKey(1) & 0xFF
        
        if key == ord('q'):
            print("[INFO] Enrollment cancelled by user.")
            break
        
        # Auto mode spaces captures with a timer instead of sleep(), so a
        # stream's buffered frames don't go stale between captures.
        auto_ready = (auto and len(faces) == 1 and faces[0].det_score >= 0.5
                      and time.time() - last_capture >= delay_between)

        if (key == ord('c') or auto_ready) and len(faces) == 1:
            face = faces[0]
            
            if face.det_score < 0.5:
                print(f"[WARN] Detection confidence too low ({face.det_score:.2f}). Try again.")
                continue
            
            embedding = face.embedding  # 512-d vector
            embeddings.append(embedding)
            capture_count += 1
            
            # Face size info
            bbox = face.bbox.astype(int)
            face_w = bbox[2] - bbox[0]
            face_h = bbox[3] - bbox[1]
            
            print(f"  [OK] Capture {capture_count}/{num_captures} | "
                  f"Confidence: {face.det_score:.3f} | "
                  f"Face size: {face_w}x{face_h} | "
                  f"Embedding dim: {embedding.shape[0]}")
            
            # Brief pause for user to change angle
            if capture_count < num_captures:
                print(f"  --> Slightly turn your head for the next capture...")
                if auto:
                    last_capture = time.time()
                else:
                    time.sleep(delay_between)
    
    # The release runs with a limit: with some drivers it never returns. On
    # a timeout the enrolment is NOT lost: print the machine-readable timeout
    # line (the classroom capture prints the same one) and fall through, so
    # main() saves the averaged embedding and this process ends by itself
    # right after (the OS frees the device even when the driver kept the
    # release). The window teardown is skipped on this path: a driver that
    # wedged the release can hang the destroy call too.
    if not release_capture(cap):
        print("CAPTURE_RELEASE_TIMEOUT", flush=True)
        print("[INFO] The camera driver did not answer the release; ending anyway.")
    else:
        cv2.destroyAllWindows()
    
    if len(embeddings) == 0:
        print("[ERROR] No embeddings captured.")
        return None
    
    # Average all captured embeddings for robustness
    avg_embedding = np.mean(embeddings, axis=0)
    
    # Normalize to unit length (L2 norm = 1.0)
    norm = np.linalg.norm(avg_embedding)
    if norm > 0:
        avg_embedding = avg_embedding / norm
    
    print(f"\n[OK] Averaged {len(embeddings)} embeddings -> final 512-d vector (L2-normalized)")
    
    # ── PRIVACY: No raw images saved ──
    # The frame data only exists in RAM during this function.
    # Only the 512-d mathematical vector is retained.
    
    return avg_embedding


# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="PRISM-AI Student Enrollment — Capture face embeddings"
    )
    parser.add_argument("--name", required=True, help="Student full name")
    parser.add_argument("--class", dest="class_name", required=True, 
                        help="Class assignment (e.g., '3A')")
    parser.add_argument("--camera", type=str,
                        default=os.environ.get("PRISM_CAMERA", "0"),
                        help="Webcam index or stream URL, e.g. "
                             "rtsp://USER:PASS@HOST:554/stream2 "
                             "(default: $PRISM_CAMERA, else 0)")
    parser.add_argument("--auto", action="store_true",
                        help="Capture automatically once a single clear face "
                             "is seen ('c' and 'q' still work)")
    parser.add_argument("--captures", type=int, default=5,
                        help="Number of face captures to average (default: 5)")
    parser.add_argument("--det-size", type=int, default=640,
                        help="Detection input size (default: 640)")
    parser.add_argument("--overwrite", action="store_true",
                        help="Replace the stored embedding if the student is "
                             "already enrolled (non-interactive)")
    parser.add_argument("--student-id", type=str, default=None,
                        help='Student UUID from Supabase (optional — enables exact-match attendance)')

    args = parser.parse_args()
    camera = parse_source(args.camera.strip())

    # Duplicate check BEFORE any camera/model work. This script is spawned by
    # Express with stdin ignored, so the old interactive "Overwrite? (y/n)"
    # prompt died with EOFError — replaced by the explicit --overwrite flag,
    # and failing fast here means no camera window ever opens just to refuse.
    db = load_database()
    existing = find_existing_entry(db["students"], args.name, args.student_id)

    if existing and not args.overwrite:
        print(f"[FAILED] Student '{args.name}' is already enrolled (ID: {existing['id']}).")
        print("         Re-run with --overwrite to replace the stored embedding.")
        sys.exit(2)

    # Initialize InsightFace
    app = init_face_app(det_size=(args.det_size, args.det_size))
    
    # Capture embeddings
    embedding = capture_embeddings(
        app,
        camera_index=camera,
        num_captures=args.captures,
        auto=args.auto,
    )
    
    if embedding is None:
        print("\n[FAILED] Enrollment failed. No embedding captured.")
        sys.exit(1)
    
    # Capture takes seconds, and another writer (the admin's remove-face
    # route, or a browser enrollment) may have changed the file meanwhile.
    # Re-load it now and merge the new entry into the fresh copy instead of
    # writing back the stale one read before capture. Same matching rule
    # (find_existing_entry: UUID first, unlinked legacy name fallback).
    db = load_database()
    if not isinstance(db.get("students"), list):
        db["students"] = []
    existing = find_existing_entry(db["students"], args.name, args.student_id)
    if existing and not args.overwrite:
        print(f"[FAILED] Student '{args.name}' was enrolled while capturing (ID: {existing['id']}).")
        print("         Re-run with --overwrite to replace the stored embedding.")
        sys.exit(2)

    if existing:
        # Re-enrollment: replace in place, keep the id, and refresh the class
        # in case the student moved sections since the first enrollment.
        existing["embedding"] = embedding.tolist()
        # This tool captures frontal samples only and writes no pose prints;
        # drop any stale guided-enrollment prints so the record cannot mix a
        # fresh average with outdated per-pose vectors (the loader reads a
        # record without pose_embeddings as front-only).
        existing.pop("pose_embeddings", None)
        existing["class"] = args.class_name
        existing["enrolled_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        # Link/update the Supabase UUID only when one was provided, so a
        # plain --overwrite re-capture never erases an existing link.
        if args.student_id:
            existing["student_uuid"] = args.student_id
        save_database(db)
        student_id = existing["id"]
        print(f"\n[OK] Replaced stored embedding for '{args.name}'")
    else:
        student_id = add_student(db, args.name, args.class_name, embedding,
                                 student_uuid=args.student_id)
    
    print(f"\n{'='*60}")
    print(f"  ENROLLMENT COMPLETE")
    print(f"  Student: {args.name}")
    print(f"  Class:   {args.class_name}")
    print(f"  ID:      {student_id}")
    print(f"  Vector:  512-d (L2-normalized)")
    print(f"  Saved:   {DB_PATH}")
    print(f"{'='*60}")


if __name__ == "__main__":
    main()
