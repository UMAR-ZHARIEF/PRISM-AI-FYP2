# Emotion model retraining (4 classes)

`retrain_emotion_4class.ipynb` trains a replacement for `ai-service/edge/best_v2.onnx` with four
classes, in this order: `focused`, `happy`, `upset`, `worried`. It uses FER2013 with the FER+
relabels, plus the dataset `best_v2` was trained on, with its labels renamed to the four classes.

The output uses the same format as `best_v2.onnx`: an Ultralytics YOLOv8n **detect** model with a
static `[1, 3, 640, 640]` input, output `[1, 4 + nc, 8400]` (so `[1, 8, 8400]`), no NMS in the
graph, and class names in the ONNX metadata key `names`. The edge service reads the class names
from that metadata, so its inference code works unchanged. Its label lists and the database do
not, as explained below.

## Running it

1. Open the notebook in Google Colab (File -> Upload notebook) and pick a GPU runtime
   (Runtime -> Change runtime type -> T4 GPU).
2. Put these on Google Drive:
   - **FER2013**: either `kaggle.json` (Kaggle -> Settings -> API -> Create New Token) at
     `MyDrive/PRISM-AI/kaggle.json`, or `fer2013.csv` (or `icml_face_data.csv`) at
     `MyDrive/PRISM-AI/datasets/fer2013.csv`. The notebook gets the FER+ labels from
     https://github.com/microsoft/FERPlus by itself.
   - **Your best_v2 dataset** (the YOLO/Roboflow export with `data.yaml`), as a folder or a zip.
   - Optional: `best_v2.onnx` at `MyDrive/PRISM-AI/best_v2.onnx`, so the stability check can compare
     old against new.
3. In the **Settings** cell, set `USER_DATASET_DIR` or `USER_DATASET_ZIP`, then check the three
   `DECISION` items: the FER+ mapping, your dataset's mapping, and the paths.
4. Choose Runtime -> Run all. If Colab disconnects during training, set `RESUME = True` and run all
   again. Checkpoints go to `MyDrive/PRISM-AI/emotion_retrain/runs/<RUN_NAME>/`.
5. The results are in `MyDrive/PRISM-AI/emotion_retrain/export/`: `emotion_4class.onnx`,
   `emotion_4class.pt`, `metrics.json`, `class_mapping.json` and `test_confusion_matrix.png`.

Before swapping anything in, read the test-set report and the **stability check** in the notebook.
The stability check gives the share of slightly changed copies of the same face that get a
different label, which is the problem this retrain is meant to fix.

## Class mapping (to be confirmed)

| FER+ emotion | best_v2 class | New class | Engagement |
|---|---|---|---|
| neutral | neutral, Serious, Thinking | `focused` | attentive |
| happiness | Happy, Excited | `happy` | attentive |
| sadness, anger, disgust, contempt | Sad, Angry, Disgust | `upset` | disengaged |
| fear, surprise | Fear, Worried | `worried` | disengaged |

`surprise -> worried` is the least certain mapping. Surprise is often positive. Setting it to
`None` drops those images instead.

## Swapping the model in

Do these steps **before** the new model reaches a real classroom run. Any step you skip either
throws data away or mislabels it:

1. **Database: a new migration is required.** `engagement_records.emotion` has a CHECK constraint
   (`supabase/migrations/0009_emotion_check_alignment.sql`) that only allows the 10 old labels.
   Every new sample (`focused`, `happy`, `upset`, `worried`) would fail to insert. Add
   `0016_...sql`, which drops the constraint and re-adds it with the old labels plus the 4 new
   lowercase ones, so old rows stay valid. Apply it to the **test** project first.
2. **`ai-service/edge/face_recognition.py`**:
   - `FALLBACK_EMOTION_CLASSES` -> `["focused", "happy", "upset", "worried"]`.
   - `ATTENTIVE_EMOTIONS` -> `{"focused", "happy"}` and `DISENGAGED_EMOTIONS` -> `{"upset", "worried"}`.
     Unknown labels currently map to no engagement state, and the server then defaults them to `attentive`.
   - `VALID_EMOTION_LABELS` is built from `FALLBACK_EMOTION_CLASSES`, so it updates once that list changes.
   - The no-face fallback `emotion = "Neutral"` (in the absent-identity payload builder) should become `"focused"`,
     or another label the new CHECK allows.
   - Point `EMOTION_MODEL_PATH` at the new file, or pass `--emotion-model path/to/emotion_4class.onnx`
     to try it without editing code.
   - Re-tune `EMOTION_MIN_SCORE` (0.30) on the camera. The score distribution of the new model
     will differ from the old one.
   - Update the comments that say "10 emotions".
3. **Frontend**: `PRISM-ai--web/src/pages/Engagement.jsx` `EMOTION_TONES` already has `focused`
   and `happy`, but not `upset` or `worried`, which would render in the neutral tone. Add
   `upset: 'r', worried: 'r'`.
4. Copy `emotion_4class.onnx` into `ai-service/edge/`. The edge venv only needs `onnxruntime`;
   it does not need torch or ultralytics.
5. Test on the camera with the head-turn gate and smoothing switched on as normal. Hold a still face
   for a minute and check that the label stays put.
