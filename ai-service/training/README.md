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

The retrained model is already the default on this branch: `ai-service/edge/emotion_4class_v1.onnx`.
The old 10-class `best_v2.onnx` has been removed, so there is no backup model file in the repo.
If you need it for a comparison, restore it from git history (`git show
fb8451f^:ai-service/edge/best_v2.onnx > <file outside the repo>`).

Already in the code:

- `face_recognition.py`: `EMOTION_MODEL_PATH`, the engagement mapping and valid labels, and a
  minimum score of 0.70 with 3 of 4 votes, chosen automatically when a 4-class model is loaded.
- `Engagement.jsx`: colours for `upset` and `worried`.
- `scripts/accuracy_test.py`: groups for the new labels, and `--emotion-model` to test another file.

**Before the 4-class model writes engagement rows to a database**, apply
`supabase/migrations/0027_emotion_four_class_labels.sql` to it. `engagement_records.emotion` has a
CHECK constraint that otherwise allows only the old labels, so every sample labelled `focused`,
`happy`, `upset` or `worried` is refused. The migration keeps the old labels, so existing rows stay
valid. Its status **needs confirming**: it is believed to be applied to the test project only.
Check the constraint on each database rather than relying on this note.

Still to do:

1. Test on the classroom camera with the head-turn gate and smoothing on. Hold a still face for a
   minute and check that the label stays put. The 0.70 score and 3 votes were tuned on held-out
   FER2013/FER+ faces, not on that camera, so re-tune `EMOTION_4CLASS_MIN_SCORE` and
   `EMOTION_4CLASS_MIN_VOTES` if needed.
2. Decide whether `worried` should count as disengaged, since it includes surprised faces (see the
   mapping above).
3. Update the privacy policy, which still says there are ten feeling labels, as a new policy version.

To try a later retrain, copy its `emotion_4class.onnx` into `ai-service/edge/` under a new version
name and pass it with `--emotion-model`. Once it proves better, change `EMOTION_MODEL_PATH`, and the
`--emotion-model` default in `scripts/accuracy_test.py`. The edge venv only needs `onnxruntime`; it
does not need torch or ultralytics.
