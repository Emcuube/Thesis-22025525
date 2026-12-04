"""Foundation-model integration without downloading a checkpoint in unit tests."""
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

from pig_risk.foundation import train_foundation, load_foundation
from pig_risk.rules import DISEASE_KEYS


class StubClassifier:
    calls = []

    def __init__(self, **kwargs):
        self.settings = kwargs

    def fit(self, values, targets):
        self.classes_ = np.unique(targets)
        self.values_ = values.copy()
        self.targets_ = targets.copy()
        type(self).calls.append(self)
        return self

    def predict_proba(self, values):
        p = np.arange(1, len(self.classes_) + 1, dtype=float)
        return np.tile(p / p.sum(), (len(values), 1))


def training_frame():
    rows = []
    for i in range(6):
        row = dict(temperature_c=23.0+i, humidity_pct=65.0+i, co2_ppm=500.0+i,
                   age_days=90.0, weight_kg=40.0, floor_wet=False, adverse_hours=0.0)
        for key in DISEASE_KEYS:
            row[f"risk_{key}_level"] = i % 3
            row[f"risk_{key}_status"] = "assessed"
        rows.append(row)
    frame = pd.DataFrame(rows)
    # One head has classes 0 and 2 only; another has no assessed training labels.
    frame["risk_app_level"] = [0, 2, 0, 2, 0, 2]
    frame["risk_ped_status"] = "not_applicable"
    return frame


class FoundationTests(unittest.TestCase):
    def setUp(self):
        StubClassifier.calls = []
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        checkpoint = self.root / "bundle/checkpoints/tabicl-v2.ckpt"
        checkpoint.parent.mkdir(parents=True)
        checkpoint.write_bytes(b"unit-test-placeholder-not-model-weights")
        self.checkpoint = checkpoint
        self.frame = training_frame()

    def tearDown(self):
        self.directory.cleanup()

    @patch("pig_risk.foundation._classifier_class", return_value=StubClassifier)
    def test_same_training_rows_and_fixed_axis_with_missing_classes(self, _factory):
        predictor, _ = train_foundation(self.frame, self.frame.iloc[:1], checkpoint_path=self.checkpoint)
        self.assertEqual(len(StubClassifier.calls), 3)
        self.assertTrue(all(len(head.targets_) == 6 for head in StubClassifier.calls))
        self.assertTrue(all(not head.settings["allow_auto_download"] for head in StubClassifier.calls))
        p = predictor.probabilities(self.frame)
        self.assertEqual(p.shape, (6, 4, 3))
        np.testing.assert_allclose(p.sum(-1), 1)
        np.testing.assert_allclose(p[:, 0, 1], 0)
        np.testing.assert_allclose(p[:, 1, :], 1/3)
        self.assertEqual(predictor.metadata["untrained_heads"], ["ped"])

    @patch("pig_risk.foundation._classifier_class", return_value=StubClassifier)
    def test_manifest_and_numeric_context_are_portable_after_relocation(self, _factory):
        predictor, _ = train_foundation(self.frame, self.frame.iloc[:1], checkpoint_path=self.checkpoint)
        path = self.root / "bundle/candidates/tabicl_v2/model.json"
        predictor.save(path)
        manifest = json.loads(path.read_text())
        self.assertFalse(Path(manifest["checkpoint"]).is_absolute())
        relocated = self.root / "relocated"
        shutil.move(self.root / "bundle", relocated)
        restored = load_foundation(relocated / "candidates/tabicl_v2/model.json")
        self.assertTrue(str(restored.checkpoint_path).startswith(str(relocated.resolve())))
        np.testing.assert_allclose(restored.probabilities(self.frame), predictor.probabilities(self.frame))
        self.assertTrue(all(Path(head.settings["model_path"]).exists() for head in restored.heads if head is not None))

    def test_missing_checkpoint_fails_without_network_download(self):
        with self.assertRaises(FileNotFoundError):
            train_foundation(self.frame, self.frame, checkpoint_path=self.root / "absent.ckpt")


if __name__ == "__main__":
    unittest.main()
