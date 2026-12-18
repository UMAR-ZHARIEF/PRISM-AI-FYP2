"""Camera-free tests for which stored entry enroll_student.py replaces.

Two students can share a name. When the server passes --student-id, the
existing entry must be matched by student_uuid, with a name fallback only
for legacy entries that have no UUID, so a namesake is never overwritten.

Run from ai-service/edge:
    venv/Scripts/python.exe -m unittest discover -s tests -v
"""

import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

EDGE_DIR = Path(__file__).resolve().parent.parent
if str(EDGE_DIR) not in sys.path:
    sys.path.insert(0, str(EDGE_DIR))

for _dep in ("cv2",):
    try:
        __import__(_dep)
    except ImportError:
        sys.modules[_dep] = types.ModuleType(_dep)

import numpy as np  # noqa: E402

_spec = importlib.util.spec_from_file_location(
    "prism_enroll_student_match", EDGE_DIR / "enroll_student.py")
es = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(es)

UUID_A = "11111111-1111-1111-1111-111111111111"
UUID_B = "22222222-2222-2222-2222-222222222222"


def entry(id_, name, uuid=None):
    return {"id": id_, "name": name, "class": "3A", "student_uuid": uuid,
            "embedding": [0.0], "enrolled_at": "2026-12-01T08:00:00"}


class FindExistingEntryTests(unittest.TestCase):
    def test_uuid_match_wins(self):
        students = [entry(1, "Ahmad bin Ali", UUID_A)]
        self.assertIs(es.find_existing_entry(students, "Ahmad bin Ali", UUID_A),
                      students[0])

    def test_uuid_match_even_if_name_changed(self):
        students = [entry(1, "Ahmad Ali", UUID_A)]
        self.assertIs(es.find_existing_entry(students, "Ahmad bin Ali", UUID_A),
                      students[0])

    def test_namesake_with_other_uuid_is_not_matched(self):
        students = [entry(1, "Ahmad bin Ali", UUID_A)]
        self.assertIsNone(
            es.find_existing_entry(students, "Ahmad bin Ali", UUID_B))

    def test_uuid_match_preferred_over_earlier_legacy_namesake(self):
        legacy = entry(1, "Ahmad bin Ali", None)
        linked = entry(2, "Ahmad bin Ali", UUID_B)
        self.assertIs(
            es.find_existing_entry([legacy, linked], "Ahmad bin Ali", UUID_B),
            linked)

    def test_legacy_entry_without_uuid_falls_back_to_name(self):
        legacy = entry(1, "Ahmad bin Ali", None)
        self.assertIs(
            es.find_existing_entry([legacy], "  ahmad BIN ali ", UUID_A),
            legacy)

    def test_legacy_fallback_skips_linked_namesake(self):
        linked = entry(1, "Ahmad bin Ali", UUID_A)
        legacy = entry(2, "Ahmad bin Ali", None)
        self.assertIs(
            es.find_existing_entry([linked, legacy], "Ahmad bin Ali", UUID_B),
            legacy)

    def test_empty_string_uuid_counts_as_legacy(self):
        legacy = entry(1, "Ahmad bin Ali", "")
        self.assertIs(
            es.find_existing_entry([legacy], "Ahmad bin Ali", UUID_A), legacy)

    def test_without_student_id_matches_by_name_as_before(self):
        linked = entry(1, "Ahmad bin Ali", UUID_A)
        self.assertIs(es.find_existing_entry([linked], "AHMAD BIN ALI"), linked)

    def test_no_match_returns_none(self):
        students = [entry(1, "Siti", UUID_A)]
        self.assertIsNone(es.find_existing_entry(students, "Ahmad", UUID_B))
        self.assertIsNone(es.find_existing_entry(students, "Ahmad"))
        self.assertIsNone(es.find_existing_entry([], "Ahmad", UUID_A))


class MainNamesakeTests(unittest.TestCase):
    """Drive main() with the camera and models mocked out."""

    def run_main(self, db, argv):
        saved = []
        emb = np.ones(512, dtype=np.float32) / np.sqrt(512)
        with mock.patch.object(es, "load_database", return_value=db), \
                mock.patch.object(es, "save_database",
                                  side_effect=lambda d: saved.append(d)), \
                mock.patch.object(es, "init_face_app", return_value=object()), \
                mock.patch.object(es, "capture_embeddings", return_value=emb), \
                mock.patch.object(es, "parse_source", side_effect=lambda s: s), \
                mock.patch.object(sys, "argv", ["enroll_student.py"] + argv), \
                mock.patch("builtins.print"):
            es.main()
        return saved

    def test_server_style_enrol_of_namesake_adds_new_entry(self):
        a = entry(1, "Ahmad bin Ali", UUID_A)
        db = {"students": [a]}
        saved = self.run_main(db, ["--name", "Ahmad bin Ali", "--class", "4B",
                                   "--overwrite", "--student-id", UUID_B])
        self.assertTrue(saved)
        students = db["students"]
        self.assertEqual(len(students), 2)
        self.assertEqual(students[0]["student_uuid"], UUID_A)
        self.assertEqual(students[0]["embedding"], [0.0])
        self.assertEqual(students[0]["class"], "3A")
        self.assertEqual(students[1]["student_uuid"], UUID_B)
        self.assertEqual(students[1]["id"], 2)
        self.assertEqual(students[1]["class"], "4B")

    def test_namesake_without_overwrite_is_not_refused(self):
        db = {"students": [entry(1, "Ahmad bin Ali", UUID_A)]}
        self.run_main(db, ["--name", "Ahmad bin Ali", "--class", "4B",
                           "--student-id", UUID_B])
        self.assertEqual(len(db["students"]), 2)

    def test_same_uuid_overwrite_replaces_in_place(self):
        a = entry(1, "Ahmad bin Ali", UUID_A)
        db = {"students": [a]}
        self.run_main(db, ["--name", "Ahmad bin Ali", "--class", "4B",
                           "--overwrite", "--student-id", UUID_A])
        self.assertEqual(len(db["students"]), 1)
        self.assertEqual(a["id"], 1)
        self.assertEqual(a["class"], "4B")
        self.assertEqual(len(a["embedding"]), 512)

    def test_legacy_entry_gets_linked_on_overwrite(self):
        legacy = entry(1, "Ahmad bin Ali", None)
        db = {"students": [legacy]}
        self.run_main(db, ["--name", "Ahmad bin Ali", "--class", "3A",
                           "--overwrite", "--student-id", UUID_A])
        self.assertEqual(len(db["students"]), 1)
        self.assertEqual(legacy["student_uuid"], UUID_A)

    def test_same_uuid_without_overwrite_exits_2(self):
        db = {"students": [entry(1, "Ahmad bin Ali", UUID_A)]}
        with self.assertRaises(SystemExit) as cm:
            self.run_main(db, ["--name", "Ahmad bin Ali", "--class", "3A",
                               "--student-id", UUID_A])
        self.assertEqual(cm.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
