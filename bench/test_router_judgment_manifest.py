import json
import shutil
import tempfile
import unittest
from pathlib import Path

from router_judgment_manifest import load_manifest, verify_task_files

BENCH = Path(__file__).resolve().parent


class ManifestTest(unittest.TestCase):
    def test_checked_in_matrix_and_task_files(self):
        manifest = load_manifest(BENCH / "router-judgment-tasks.json")
        self.assertEqual(len(manifest["tasks"]), 4)
        for task in manifest["tasks"]:
            verify_task_files(task, BENCH / "tasks")

    def test_changed_prompt_is_rejected_before_running_cell(self):
        task = load_manifest(BENCH / "router-judgment-tasks.json")["tasks"][0]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest = root / task["slug"]
            shutil.copytree(BENCH / "tasks" / task["slug"], dest)
            (dest / "prompt.txt").write_text("wrong prompt")
            with self.assertRaisesRegex(ValueError, "prompt.txt.*digest mismatch"):
                verify_task_files(task, root)

    def test_duplicated_arm_position_is_rejected(self):
        name = "router-judgment-tasks.json"
        manifest = load_manifest(BENCH / name)
        manifest["tasks"][0]["armOrder"].reverse()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / name
            path.write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, "rotation"):
                load_manifest(path)
